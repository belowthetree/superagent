import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  AtSign,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ImagePlus,
  Layers,
  ListPlus,
  Loader2,
  PanelLeft,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldEllipsis,
  ShieldOff,
  ShieldPlus,
  Sparkles,
  Square,
  X,
} from 'lucide-react'
import {
  BUILTIN_ACP_AGENT_IDS,
  DEFAULT_SEARCH_ROUTER_ID,
  MAX_ACTIVE_AGENTS_PER_SESSION,
  MAX_MEMORY_LINES,
  REASONING_EFFORT_OPTIONS,
  enrichProviderModeOption,
  getDeckDirections,
  isDefaultWorkspace,
  isLocalAgentRuntimeConfig,
  normalizeMemoryLine,
  resolveNextModeId,
  resolveReasoningForModel,
  type AddAgentToSessionOptions,
  type AgentActiveRunSnapshot,
  type AgentApprovalDecision,
  type AgentApprovalPolicy,
  type AgentApprovalRequest,
  type AgentConfig,
  type AgentEvent,
  type AgentExternalRuntimeConfig,
  type AgentFileSuggestionEntry,
  type AgentFileSuggestionsResponse,
  type AgentImageAttachmentData,
  type AgentImageAttachmentInput,
  type AgentMemoryEntry,
  type AgentMessageBlock,
  type AgentOverlayContext,
  type AgentQuestionRequest,
  type AgentQuestionResponse,
  type AgentQuestionValue,
  type AgentQueuedPromptItem,
  type AgentSessionActionsState,
  type AgentSessionDetail,
  type AgentSessionMessage,
  type AgentSessionMeta,
  type AgentSessionOlderMessagesResult,
  type AgentSessionViewCursor,
  type AgentSessionViewOptions,
  type AgentSessionViewPagination,
  type AgentSessionViewResult,
  type AgentSessionsUpdatedEvent,
  type AgentSettingsTab,
  type AgentSlashCommand,
  type AgentStatusSummary,
  type AgentToolCallDetailPayload,
  type AgentWorkspace,
  type ChatFileLinkTarget,
  type ArchiveAgentTabResult,
  type DeckConfig,
  type DeckState,
  type ForkSessionTurnResult,
  type LastComposerSelection,
  type LlmProviderConfig,
  type MergedDeskConfig,
  type ProviderModeIcon,
  type ProviderModeOption,
  type ProviderModelsResponse,
  type ReasoningOptionItem,
  type RegenerateSessionTurnResult,
  type RemainingQuotasSnapshot,
  type ReplaceAgentTabResult,
  type RestoreAgentTabResult,
  type RouterAgentConfig,
  type RouterEvent,
  type RouterExecuteCommandResult,
  type RouterSkillMeta,
  type RouterStatusSummary,
  type SessionUsageSummary,
  type ToolRiskLevel,
  type VoiceTranscriptDeliveredEvent,
} from '@superagent/shared'
import { motionClass } from '../motion'
import { useI18n } from '../i18n'
import {
  insertVoiceTranscriptAtSelection,
  resolveAgentPanelEscapeAction,
  resolveDeliveredAgentTranscriptAction,
  resolveVoiceButtonClickAction,
  useVoiceCapture,
  type VoiceComposerDraftSnapshot,
} from '../plugin-voice/useVoiceCapture'
import { VoiceWaveButton } from '../plugin-voice/VoiceWaveButton'
import { ComposerModelPicker, type ComposerTarget } from './ComposerModelPicker'
import { WorkspaceSidebar, resolveDefaultNewSessionWorkspaceId } from './WorkspaceSidebar'
import { SessionAgentTabBar } from './SessionAgentTabBar'
import { AgentQuestionPanel, buildDefaultQuestionValues } from './AgentQuestionPanel'
import {
  getGroupTabs,
  resolveAltDigitTabIndex,
  resolveNextTabAfterArchive,
} from './session-groups'
import {
  ConversationStream,
  type ConversationImagePreviewItem,
  type PendingUserMessage,
  type StreamingDraft,
} from './ConversationStream'
import {
  INITIAL_VISIBLE_ENTRIES,
  LOAD_EARLIER_BATCH_SIZE,
  MAX_CACHED_SESSION_DETAILS,
  MAX_KEEP_ALIVE_SESSIONS,
  isSessionDetailEquivalent,
  mergeSessionViewWithCachedOlder,
  prependOlderMessagesToSession,
  removeFromKeepAliveSessionPool,
  touchKeepAliveSessionPool,
  type KeepAliveSessionPool,
  type SessionScrollSnapshot,
} from './conversation-scroll'
import { ContextWindowMeter } from './ContextWindowMeter'
import { SessionSwitcherModal } from './SessionSwitcherModal'
import { LongTermMemoryModal } from './LongTermMemoryModal'
import {
  PaneLauncherMenu,
  SessionPaneWorkspace,
  resolvePaneEscapeAction,
  useSessionPanesState,
} from './panes/SessionPaneWorkspace'
import {
  CLOSED_SESSION_SWITCHER,
  buildRecentSwitchableSessions,
  getSelectedSwitcherSessionId,
  isCtrlTabEvent,
  isFocusComposerShortcutEvent,
  isAddAgentTabShortcutEvent,
  isNewSessionShortcutEvent,
  moveSessionSwitcherIndex,
  openOrStepSessionSwitcher,
  type SessionSwitcherState,
} from './session-switcher'
import { applyAgentEventToBlocks } from './conversation-model'
import { buildToolCallDetail } from './tool-detail-parser'
import { isMermaidCodeLanguage, wrapCodeInMarkdownFence } from './markdown-plugins'
import {
  CLIENT_SLASH_COMMANDS,
  applySlashCommandSelection,
  detectSlashCommandQuery,
  filterSlashCommands,
  getSlashCommandDescription,
  mergeAvailableSlashCommands,
  resolveDirectClientSlashCommand,
  resolveClientSlashResetAction,
} from './composer-commands'
import {
  applyFileMentionSelection,
  extractFileMentionTokens,
  findActiveFileMention,
  insertAtTrigger,
  insertMultipleFileMentions,
  removeFileMentionToken,
  resolveFileMentionKeyAction,
  toMentionPath,
  type ParsedFileMentionToken,
} from './composer-file-mentions'
import {
  ComposerFileMentionMenu,
  ComposerMentionChips,
} from './ComposerFileMentionMenu'
import {
  attachmentInputToPending,
  extractClipboardImageFiles,
  formatImageByteSize,
  inferImageMimeType,
  pendingImagesToInputs,
  readImageFileToPending,
  validateAndMergePendingImages,
  type ComposerPendingImage,
} from './composer-image-attachments'

function areOptionalStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  if (a === b) return true
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false
  if (!a || !b) return true
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function areSessionMetasEqual(a: AgentSessionMeta[], b: AgentSessionMeta[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id ||
      x.title !== y.title ||
      x.pinned !== y.pinned ||
      x.archived !== y.archived ||
      x.archivedAt !== y.archivedAt ||
      x.runtimeId !== y.runtimeId ||
      x.workspaceId !== y.workspaceId ||
      x.unread !== y.unread ||
      x.sessionKind !== y.sessionKind ||
      x.routerId !== y.routerId ||
      x.parentRouterId !== y.parentRouterId ||
      x.subagentId !== y.subagentId ||
      x.subagentName !== y.subagentName ||
      x.providerKind !== y.providerKind ||
      x.providerId !== y.providerId ||
      x.modelId !== y.modelId ||
      x.reasoningEffort !== y.reasoningEffort ||
      x.modeId !== y.modeId ||
      x.routerTargetOverridden !== y.routerTargetOverridden ||
      x.groupId !== y.groupId ||
      x.groupTitle !== y.groupTitle ||
      x.tabOrder !== y.tabOrder ||
      x.tabLabel !== y.tabLabel ||
      x.tabLabelCustom !== y.tabLabelCustom ||
      x.firstUserPrompt !== y.firstUserPrompt ||
      x.tabArchived !== y.tabArchived ||
      x.tabArchivedAt !== y.tabArchivedAt ||
      x.openPaneCount !== y.openPaneCount ||
      x.createdAt !== y.createdAt ||
      x.updatedAt !== y.updatedAt ||
      x.messageCount !== y.messageCount ||
      x.lastPreview !== y.lastPreview ||
      !areOptionalStringArraysEqual(x.tags, y.tags)
    ) {
      return false
    }
  }
  return true
}

function areWorkspacesEqual(a: AgentWorkspace[], b: AgentWorkspace[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.rootPath !== y.rootPath ||
      x.color !== y.color ||
      x.defaultRuntimeId !== y.defaultRuntimeId ||
      x.defaultModelId !== y.defaultModelId ||
      x.collapsed !== y.collapsed ||
      x.sortOrder !== y.sortOrder ||
      x.description !== y.description ||
      x.ownerRouterId !== y.ownerRouterId ||
      x.isDefault !== y.isDefault ||
      x.createdAt !== y.createdAt ||
      x.updatedAt !== y.updatedAt ||
      !areOptionalStringArraysEqual(x.tags, y.tags)
    ) {
      return false
    }
  }
  return true
}

function areTurnActionEntriesEqual(
  a: AgentSessionActionsState['turns'][string] | undefined,
  b: AgentSessionActionsState['turns'][string] | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.canFork === b.canFork &&
    a.canRewind === b.canRewind &&
    a.forkCursorId === b.forkCursorId &&
    a.rewindCursorId === b.rewindCursorId
  )
}

function areSessionActionsEqual(
  a: AgentSessionActionsState | null,
  b: AgentSessionActionsState | null
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.sessionId !== b.sessionId ||
    a.runtimeId !== b.runtimeId ||
    a.supportsFork !== b.supportsFork ||
    a.supportsRewind !== b.supportsRewind
  ) {
    return false
  }
  const keysA = Object.keys(a.turns)
  const keysB = Object.keys(b.turns)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]
    if (!areTurnActionEntriesEqual(a.turns[k], b.turns[k])) {
      return false
    }
  }
  return true
}

export function stabilizeSessionActionsState(
  prev: AgentSessionActionsState | null,
  next: AgentSessionActionsState | null
): AgentSessionActionsState | null {
  if (areSessionActionsEqual(prev, next)) return prev
  if (!prev || !next || prev.sessionId !== next.sessionId) return next
  let reusedCount = 0
  const stabilizedTurns: AgentSessionActionsState['turns'] = {}
  const nextKeys = Object.keys(next.turns)
  for (let i = 0; i < nextKeys.length; i += 1) {
    const k = nextKeys[i]
    const prevTurn = prev.turns[k]
    const nextTurn = next.turns[k]
    if (prevTurn && areTurnActionEntriesEqual(prevTurn, nextTurn)) {
      stabilizedTurns[k] = prevTurn
      reusedCount += 1
    } else {
      stabilizedTurns[k] = nextTurn
    }
  }
  if (reusedCount === 0) return next
  return {
    ...next,
    turns: stabilizedTurns,
  }
}

function isDraftRicher(
  candidate: readonly AgentMessageBlock[],
  incoming: readonly AgentMessageBlock[]
): boolean {
  if (candidate.length !== incoming.length) return candidate.length > incoming.length
  if (candidate.length === 0) return false
  const a = candidate[candidate.length - 1]
  const b = incoming[incoming.length - 1]
  if (a.kind === b.kind && (a.kind === 'text' || a.kind === 'thought')) {
    return a.text.length > (b as typeof a).text.length
  }
  return false
}

export interface AgentPanelRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

export interface AgentPanelProps {
  rpc: AgentPanelRpcLike
  activeDisplayId?: string
  initialContext?: AgentOverlayContext | null
  initialSessions?: AgentSessionMeta[]
  initialActiveSession?: AgentSessionDetail | null
  initialDiscoveryByKey?: Record<string, ProviderModelsResponse>
  initialComposerTarget?: ComposerTarget
  exiting?: boolean
  active?: boolean
  variant?: 'modal' | 'home'
  deckState?: DeckState | null
  overlayMode?: boolean
  overlayPagerSide?: 'right' | 'left'
  onOpenRouterViewer?: () => void
  onSwitchToDeck?: () => void
  onClose: () => void
}

export const COMPOSER_MIN_HEIGHT_PX = 64
export const COMPOSER_MAX_HEIGHT_PX = 200
const DRAFT_NEW_KEY = '__new__'
const EMPTY_MESSAGES: readonly AgentSessionMessage[] = []
const LAST_COMPOSER_SELECTION_STORAGE_KEY = 'sa.agent.lastComposerSelection'

function readStoredComposerSelection(): LastComposerSelection | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(LAST_COMPOSER_SELECTION_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<LastComposerSelection>
    if (
      (parsed.providerKind !== 'llm' && parsed.providerKind !== 'acp') ||
      typeof parsed.providerId !== 'string' ||
      !parsed.providerId.trim()
    ) {
      return null
    }
    return {
      providerKind: parsed.providerKind,
      providerId: parsed.providerId.trim(),
      modelId: typeof parsed.modelId === 'string' ? parsed.modelId : '',
      ...(typeof parsed.reasoningEffort === 'string' && parsed.reasoningEffort
        ? { reasoningEffort: parsed.reasoningEffort }
        : {}),
      ...(typeof parsed.modeId === 'string' && parsed.modeId ? { modeId: parsed.modeId } : {}),
      ...(typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
        ? { sessionId: parsed.sessionId.trim() }
        : {}),
      ...(typeof parsed.updatedAt === 'number' ? { updatedAt: parsed.updatedAt } : {}),
    }
  } catch {
    return null
  }
}

function writeStoredComposerSelection(sel: LastComposerSelection): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(LAST_COMPOSER_SELECTION_STORAGE_KEY, JSON.stringify(sel))
  } catch {
    // 忽略存储错误
  }
}

export function resolveEnabledSavedComposerTarget(
  saved: LastComposerSelection | null | undefined,
  enabledLlms: readonly LlmProviderConfig[],
  enabledAcps: readonly [string, AgentExternalRuntimeConfig][]
): ComposerTarget | null {
  if (!saved?.providerId) return null
  if (saved.providerKind === 'llm') {
    const matchedLlm = enabledLlms.find((p) => p.id === saved.providerId)
    if (!matchedLlm) return null
    return {
      providerKind: 'llm',
      providerId: matchedLlm.id,
      modelId: saved.modelId || matchedLlm.model,
    }
  }
  if (saved.providerKind === 'acp') {
    if (!enabledAcps.some(([id]) => id === saved.providerId)) return null
    return {
      providerKind: 'acp',
      providerId: saved.providerId,
      modelId: saved.modelId || 'default',
    }
  }
  return null
}

export function isUnboundEmptySession(
  session: Pick<AgentSessionMeta, 'messageCount' | 'providerId' | 'runtimeId' | 'modelId'>
): boolean {
  if (session.messageCount > 0) return false
  if (session.providerId) return false
  if (session.modelId) return false
  if (session.runtimeId && session.runtimeId !== 'builtin') return false
  return true
}

export function resolveStartupSavedComposerOverride(params: {
  saved: LastComposerSelection | null | undefined
  preferred: AgentSessionMeta
  enabledLlms: readonly LlmProviderConfig[]
  enabledAcps: readonly [string, AgentExternalRuntimeConfig][]
  defaultModeByRuntime?: Record<string, string>
}): {
  target: ComposerTarget
  reasoningEffort: string
  modeId: string
} | null {
  const { saved, preferred, enabledLlms, enabledAcps, defaultModeByRuntime } = params
  if (!saved?.providerId) return null
  if (preferred.sessionKind === 'router') return null
  if (typeof saved.updatedAt !== 'number' || saved.updatedAt <= preferred.updatedAt) return null
  const matchesSession = Boolean(saved.sessionId && saved.sessionId === preferred.id)
  if (!matchesSession && !isUnboundEmptySession(preferred)) return null
  const target = resolveEnabledSavedComposerTarget(saved, enabledLlms, enabledAcps)
  if (!target) return null
  const reasoningEffort = saved.reasoningEffort || 'default'
  const modeId =
    target.providerKind === 'acp'
      ? (saved.modeId || defaultModeByRuntime?.[target.providerId] || '')
      : ''
  return { target, reasoningEffort, modeId }
}

export function shouldApplySearchAgentInRefreshMeta(params: {
  isSearchRole: boolean
  hasSearchAgentProvider: boolean
  searchRouterId?: string
  activeSession: Pick<AgentSessionMeta, 'sessionKind'> | null
  userChangedTarget: boolean
}): boolean {
  const { isSearchRole, hasSearchAgentProvider, searchRouterId, activeSession, userChangedTarget } =
    params
  return (
    isSearchRole &&
    hasSearchAgentProvider &&
    !userChangedTarget &&
    (searchRouterId === '' || !activeSession)
  )
}

export function shouldSendExplicitComposerTargetForSession(params: {
  session: Pick<AgentSessionMeta, 'sessionKind' | 'routerTargetOverridden'> | null
  userChangedTarget: boolean
}): boolean {
  const { session, userChangedTarget } = params
  return (
    !session ||
    session.sessionKind !== 'router' ||
    userChangedTarget ||
    Boolean(session.routerTargetOverridden)
  )
}

export function resolveAgentStatusDraftSyncAction(params: {
  active: boolean
  activeSessionId: string | null
  draft: { sessionId: string; runId: string; startedAt: number } | null
  activeRuns: readonly { runId: string }[]
  pendingFinishedRunId: string | null
  now?: number
}): 'none' | 'load' | 'defer' {
  const { active, activeSessionId, draft, activeRuns, pendingFinishedRunId, now = Date.now() } =
    params
  if (
    !draft ||
    !activeSessionId ||
    draft.sessionId !== activeSessionId ||
    activeRuns.some((r) => r.runId === draft.runId) ||
    now - draft.startedAt <= 1500
  ) {
    return 'none'
  }
  if (pendingFinishedRunId === draft.runId) {
    return 'none'
  }
  if (!active) {
    return 'defer'
  }
  return 'load'
}

function formatJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function sessionMatchesAcpRuntime(
  session: AgentSessionDetail | null | undefined,
  runtimeId: string
): boolean {
  if (!session || !runtimeId) return false
  return (
    (session.providerKind === 'acp' && session.providerId === runtimeId) ||
    session.runtimeId === runtimeId
  )
}

function renderModeIcon(
  icon?: ProviderModeIcon,
  size = 12,
  className = 'shrink-0 opacity-80',
  style?: React.CSSProperties
): React.ReactElement {
  switch (icon) {
    case 'ShieldEllipsis':
      return <ShieldEllipsis size={size} className={className} style={style} />
    case 'ShieldPlus':
      return <ShieldPlus size={size} className={className} style={style} />
    case 'ShieldCheck':
      return <ShieldCheck size={size} className={className} style={style} />
    case 'ShieldAlert':
      return <ShieldAlert size={size} className={className} style={style} />
    case 'ShieldOff':
      return <ShieldOff size={size} className={className} style={style} />
    default:
      return <Shield size={size} className={className} style={style} />
  }
}

function localizeModeOptionWith(
  opt: ProviderModeOption,
  runtimeHint: string,
  l: (zh: string, en: string, vars?: Record<string, string | number>) => string
): ProviderModeOption {
  const enriched = enrichProviderModeOption(opt, runtimeHint)
  switch (enriched.id) {
    case 'read-only':
      return {
        ...enriched,
        label: enriched.label === '只读模式' ? l('只读模式', 'Read-only') : enriched.label,
        desc:
          enriched.desc === '仅允许读取分析工作区，修改与命令需审批确认'
            ? l(
                '仅允许读取分析工作区，修改与命令需审批确认',
                'Read and analyze only; edits and commands require approval'
              )
            : enriched.desc,
      }
    case 'auto':
      return {
        ...enriched,
        label: enriched.label === '默认权限' ? l('默认权限', 'Default') : enriched.label,
        desc:
          enriched.desc === '工作区内可编辑与运行命令，越界或高危操作需审批'
            ? l(
                '工作区内可编辑与运行命令，越界或高危操作需审批',
                'Edit and run commands inside workspace; approve risky actions'
              )
            : enriched.desc,
      }
    case 'auto-review':
      return {
        ...enriched,
        label: enriched.label === '自动审核' ? l('自动审核', 'Auto-review') : enriched.label,
        desc:
          enriched.desc === '工作区可写权限，常规审批交由自动审核子智能体评估'
            ? l(
                '工作区可写权限，常规审批交由自动审核子智能体评估',
                'Workspace write permissions; eligible approvals routed to auto-reviewer'
              )
            : enriched.desc,
      }
    case 'full-access':
      return {
        ...enriched,
        label: enriched.label === '完全访问' ? l('完全访问', 'Full Access') : enriched.label,
        desc:
          enriched.desc === '无审批限制执行文件修改、命令与网络操作'
            ? l(
                '无审批限制执行文件修改、命令与网络操作',
                'Edit files, run commands, and access network without prompts'
              )
            : enriched.desc === '自动批准工具权限请求，不再逐次弹窗确认'
              ? l(
                  '自动批准工具权限请求，不再逐次弹窗确认',
                  'Approve tool permission requests automatically without asking'
                )
              : enriched.desc,
      }
    default:
      return enriched
  }
}

const COMPOSER_DANGER_RED = 'var(--desk-danger)'
const COMPOSER_DANGER_BG = 'var(--desk-danger-soft)'
const COMPOSER_DANGER_BG_HOVER = 'color-mix(in srgb, var(--desk-danger) 24%, transparent)'
const COMPOSER_DANGER_BORDER = 'color-mix(in srgb, var(--desk-danger) 42%, transparent)'
const HEADER_SETTINGS_ICON_COLOR = 'var(--desk-text-secondary)'

export const AgentPanel: React.FC<AgentPanelProps> = ({
  rpc,
  activeDisplayId,
  initialContext,
  initialSessions,
  initialActiveSession,
  initialDiscoveryByKey,
  initialComposerTarget,
  exiting = false,
  active = true,
  variant = 'modal',
  deckState,
  overlayMode = false,
  overlayPagerSide,
  onOpenRouterViewer,
  onSwitchToDeck,
  onClose,
}) => {
  const { l, t, locale } = useI18n()
  const starterPrompts = useMemo(
    () => [
      l('列出当前打开的窗口与所在屏幕', 'List currently open windows and their displays'),
      l('帮我创建一个剪贴板代码收藏挂件', 'Create a clipboard code snippet widget for me'),
      l(
        '把桌面切换为浅色主题并检查插件状态',
        'Switch desktop to light theme and check plugin status'
      ),
      l(
        '检查当前工作区状态并总结最近修改',
        'Check current workspace status and summarize recent changes'
      ),
    ],
    [l]
  )
  const riskMeta = useMemo<Record<ToolRiskLevel, { label: string; tone: string }>>(
    () => ({
      read: { label: l('只读', 'Read-only'), tone: 'desk-chip-success' },
      mutate: { label: l('变更', 'Mutate'), tone: '' },
      dangerous: { label: l('危险', 'Dangerous'), tone: 'desk-chip-danger' },
    }),
    [l]
  )
  const sourceLabels = useMemo<Record<'builtin' | 'plugin' | 'mcp' | 'acp', string>>(
    () => ({
      builtin: l('内置', 'Built-in'),
      plugin: l('插件', 'Plugin'),
      mcp: 'MCP',
      acp: 'ACP',
    }),
    [l]
  )
  const policyOptions = useMemo<
    Array<{ id: AgentApprovalPolicy; label: string; desc: string; icon: ProviderModeIcon }>
  >(
    () => [
      {
        id: 'strict',
        label: l('严格', 'Strict'),
        desc: l(
          '每次变更与危险操作都需确认',
          'Require approval for all mutations and dangerous actions'
        ),
        icon: 'Shield',
      },
      {
        id: 'balanced',
        label: l('平衡', 'Balanced'),
        desc: l(
          '变更可按会话放行，危险始终确认',
          'Allow mutations per session; always confirm dangerous actions'
        ),
        icon: 'ShieldCheck',
      },
      {
        id: 'trusted',
        label: l('信任', 'Trusted'),
        desc: l(
          '变更自动放行，危险始终确认',
          'Auto-allow mutations; always confirm dangerous actions'
        ),
        icon: 'ShieldAlert',
      },
    ],
    [l]
  )
  const localizeReasoningOption = useCallback(
    (opt: ReasoningOptionItem): ReasoningOptionItem => {
      const lowerLabel = opt.label.trim().toLowerCase()
      switch (opt.id) {
        case 'default':
          return opt.label === '默认' || lowerLabel === 'default'
            ? {
                ...opt,
                label: l('默认', 'Default'),
                desc:
                  opt.desc === '跟随模型默认思考强度'
                    ? l('跟随模型默认思考强度', 'Follow model default reasoning effort')
                    : opt.desc,
              }
            : opt
        case 'none':
          return opt.label === '关闭' || lowerLabel === 'none'
            ? {
                ...opt,
                label: l('关闭', 'Off'),
                desc:
                  opt.desc === '关闭扩展思考（如模型支持）'
                    ? l('关闭扩展思考（如模型支持）', 'Disable extended thinking (if supported)')
                    : opt.desc,
              }
            : opt
        case 'minimal':
          return opt.label === '极低' || lowerLabel === 'minimal'
            ? { ...opt, label: l('极低', 'Minimal') }
            : opt
        case 'low':
          return opt.label === '低' || lowerLabel === 'low'
            ? {
                ...opt,
                label: l('低', 'Low'),
                desc:
                  opt.desc === '轻度思考，响应更快'
                    ? l('轻度思考，响应更快', 'Light reasoning for faster responses')
                    : opt.desc,
              }
            : opt
        case 'medium':
          return opt.label === '中' || lowerLabel === 'medium'
            ? {
                ...opt,
                label: l('中', 'Medium'),
                desc:
                  opt.desc === '平衡速度与推理深度'
                    ? l('平衡速度与推理深度', 'Balance speed and reasoning depth')
                    : opt.desc,
              }
            : opt
        case 'high':
          return opt.label === '高' || lowerLabel === 'high'
            ? {
                ...opt,
                label: l('高', 'High'),
                desc:
                  opt.desc === '深度推理，适合复杂任务'
                    ? l('深度推理，适合复杂任务', 'Deep reasoning for complex tasks')
                    : opt.desc,
              }
            : opt
        case 'xhigh':
          return opt.label === '极高' || lowerLabel === 'xhigh'
            ? {
                ...opt,
                label: l('极高', 'XHigh'),
                desc:
                  opt.desc === '最大思考深度（如模型支持）'
                    ? l('最大思考深度（如模型支持）', 'Maximum reasoning depth (if supported)')
                    : opt.desc,
              }
            : opt
        case 'max':
          return opt.label === '最大' || lowerLabel === 'max'
            ? { ...opt, label: l('最大', 'Max') }
            : opt
        default:
          return opt
      }
    },
    [l]
  )
  const isHome = variant === 'home'
  const [sessions, setSessions] = useState<AgentSessionMeta[]>(() => initialSessions ?? [])
  const [workspaces, setWorkspaces] = useState<AgentWorkspace[]>([])
  const workspacesRef = useRef<AgentWorkspace[]>([])
  workspacesRef.current = workspaces
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => initialActiveSession?.id ?? null
  )
  const [activeSession, setActiveSession] = useState<AgentSessionDetail | null>(
    () => initialActiveSession ?? null
  )
  const [altKeyHeld, setAltKeyHeld] = useState(false)
  const [busyArchiveSessionId, setBusyArchiveSessionId] = useState<string | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('sa.agent.sidebarWidth'))
      if (Number.isFinite(saved) && saved >= 220 && saved <= 380) return saved
    } catch {
      // 忽略存储错误
    }
    return 252
  })
  const [memoryModalOpen, setMemoryModalOpen] = useState<boolean>(
    initialContext?.initialTab === 'memory'
  )
  const memoryModalOpenRef = useRef(memoryModalOpen)
  memoryModalOpenRef.current = memoryModalOpen
  const creatingSessionRef = useRef(false)
  const addingAgentTabRef = useRef(false)
  const handleCreateSessionRef = useRef<((workspaceId?: string) => Promise<void>) | null>(null)
  const handleQuickAddAgentTabRef = useRef<(() => Promise<void>) | null>(null)
  const [memoryModalSaving, setMemoryModalSaving] = useState(false)
  const [memoryModalError, setMemoryModalError] = useState<string | null>(null)
  const [deckConfig, setDeckConfig] = useState<DeckConfig | null>(null)

  const [providers, setProviders] = useState<LlmProviderConfig[]>([])
  const [activeProviderId, setActiveProviderId] = useState('')
  const [activeProviderModel, setActiveProviderModel] = useState('')
  const initialStoredSelection = useMemo(
    () => (initialComposerTarget ? null : readStoredComposerSelection()),
    [initialComposerTarget]
  )
  const [composerTarget, setComposerTarget] = useState<ComposerTarget>(
    () =>
      initialComposerTarget ??
      (initialStoredSelection
        ? {
            providerKind: initialStoredSelection.providerKind,
            providerId: initialStoredSelection.providerId,
            modelId: initialStoredSelection.modelId,
          }
        : {
            providerKind: 'llm',
            providerId: '',
            modelId: '',
          })
  )
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [composerFocused, setComposerFocused] = useState(false)
  const [reasoningPopoverOpen, setReasoningPopoverOpen] = useState(false)
  const [policyPopoverOpen, setPolicyPopoverOpen] = useState(false)
  const [reasoningEffort, setReasoningEffort] = useState<string>(
    () => initialStoredSelection?.reasoningEffort ?? 'default'
  )
  const [providerDiscoveryByKey, setProviderDiscoveryByKey] = useState<
    Record<string, ProviderModelsResponse>
  >(() => (initialDiscoveryByKey ? { ...initialDiscoveryByKey } : {}))
  const [acpModeId, setAcpModeId] = useState<string>(() =>
    initialStoredSelection?.providerKind === 'acp' ? (initialStoredSelection.modeId ?? '') : ''
  )
  const [refreshingDiscovery, setRefreshingDiscovery] = useState(false)
  const [agentConfig, setAgentConfig] = useState<AgentConfig | null>(null)
  const [agentStatus, setAgentStatus] = useState<AgentStatusSummary>({
    runningCount: 0,
    waitingApprovalCount: 0,
    activeRuns: [],
  })
  const [pendingApprovals, setPendingApprovals] = useState<AgentApprovalRequest[]>([])
  const [pendingQuestions, setPendingQuestions] = useState<AgentQuestionRequest[]>([])
  const [questionDrafts, setQuestionDrafts] = useState<
    Record<string, Record<string, AgentQuestionValue>>
  >({})
  const [sessionUsage, setSessionUsage] = useState<SessionUsageSummary | null>(null)
  const [sessionActionsState, setSessionActionsState] = useState<AgentSessionActionsState | null>(null)
  const [forkingUserMessageId, setForkingUserMessageId] = useState<string | null>(null)
  const [rewindingUserMessageId, setRewindingUserMessageId] = useState<string | null>(null)
  const [remainingQuotas, setRemainingQuotas] = useState<RemainingQuotasSnapshot | null>(null)
  const [loadingQuotas, setLoadingQuotas] = useState(false)
  const [providerCommands, setProviderCommands] = useState<AgentSlashCommand[]>([])
  const [routerSkillCommands, setRouterSkillCommands] = useState<AgentSlashCommand[]>([])
  const [toolsRefreshTick, setToolsRefreshTick] = useState(0)
  const [cursorPos, setCursorPos] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashActiveIdx, setSlashActiveIdx] = useState(0)
  const [fileMentionDismissed, setFileMentionDismissed] = useState(false)
  const [fileMentionActiveIdx, setFileMentionActiveIdx] = useState(0)
  const [fileSuggestions, setFileSuggestions] = useState<AgentFileSuggestionEntry[]>([])
  const [fileSuggestResolved, setFileSuggestResolved] = useState<{
    query: string
    cwd: string
  } | null>(null)
  const [fileSuggestLoading, setFileSuggestLoading] = useState(false)
  const [fileSuggestError, setFileSuggestError] = useState<string | null>(null)
  const [fileSuggestRootPath, setFileSuggestRootPath] = useState('')
  const [fileSuggestRetryTick, setFileSuggestRetryTick] = useState(0)
  const [inlineNotice, setInlineNotice] = useState<string | null>(null)
  const [memories, setMemories] = useState<AgentMemoryEntry[]>([])
  const [routers, setRouters] = useState<RouterAgentConfig[]>([])
  const [routerStatus, setRouterStatus] = useState<RouterStatusSummary | null>(null)
  const [selectedArchivedSubrouterId, setSelectedArchivedSubrouterId] = useState<string | null>(null)
  const routersRef = useRef(routers)
  routersRef.current = routers
  const routersById = useMemo(() => {
    const map = new Map<string, RouterAgentConfig>()
    for (const r of routers) map.set(r.id, r)
    return map
  }, [routers])

  const [input, setInput] = useState('')
  const [pendingImages, setPendingImages] = useState<ComposerPendingImage[]>([])
  const [composerDragOver, setComposerDragOver] = useState(false)
  const [lightboxImage, setLightboxImage] = useState<ConversationImagePreviewItem | null>(null)
  const [draft, setDraft] = useState<StreamingDraft | null>(null)
  const [pendingUserMessage, setPendingUserMessage] = useState<PendingUserMessage | null>(null)
  const [queuedMessages, setQueuedMessages] = useState<AgentQueuedPromptItem[]>([])
  const [errorBanner, setErrorBanner] = useState<{ message: string; fallbackRuntimeId?: string } | null>(null)
  const [switcherState, setSwitcherState] = useState<SessionSwitcherState>(CLOSED_SESSION_SWITCHER)

  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  const refreshSessionActionsState = useCallback(
    async (sessionId: string | null | undefined) => {
      if (!sessionId) {
        setSessionActionsState(null)
        return
      }
      const next = await rpc
        .invoke<AgentSessionActionsState>('agent.getSessionActionsState', sessionId)
        .catch(() => null)
      if (activeSessionIdRef.current === sessionId) {
        const resolved = next ?? null
        setSessionActionsState((prev) => stabilizeSessionActionsState(prev, resolved))
      }
    },
    [rpc]
  )
  const activeSessionRef = useRef<AgentSessionDetail | null>(activeSession)
  const sessionsRef = useRef<AgentSessionMeta[]>(sessions)
  const activeTabByGroupRef = useRef<Map<string, string>>(new Map())
  const activeGroupTabsRef = useRef<AgentSessionMeta[]>([])
  const pendingApprovalsRef = useRef<AgentApprovalRequest[]>(pendingApprovals)
  const pendingQuestionsRef = useRef<AgentQuestionRequest[]>(pendingQuestions)
  const primarySearchRouterSessionIdRef = useRef<string | undefined>(undefined)
  const sessionVisitTimesRef = useRef<Map<string, number>>(new Map())
  const visitClockRef = useRef(0)
  const prevVisitedSessionIdRef = useRef<string | null>(null)
  const switcherStateRef = useRef<SessionSwitcherState>(switcherState)
  const agentConfigRef = useRef<AgentConfig | null>(null)
  const agentStatusRef = useRef<AgentStatusSummary>(agentStatus)
  const draftRef = useRef<StreamingDraft | null>(draft)
  const pendingDraftRef = useRef<StreamingDraft | null>(draft)
  const draftRafRef = useRef<number | null>(null)
  const activePropRef = useRef(active)
  activePropRef.current = active
  const refreshSessionsInFlightRef = useRef<Promise<AgentSessionMeta[]> | null>(null)
  const refreshSessionsPendingRef = useRef(false)
  const deferredSyncOnActivateRef = useRef<{
    sessions: boolean
    lastSessionsEvent: AgentSessionsUpdatedEvent | null
    sessionId: string | null
    actionsSessionId: string | null
    pendingFinishedRunId: string | null
  }>({
    sessions: false,
    lastSessionsEvent: null,
    sessionId: null,
    actionsSessionId: null,
    pendingFinishedRunId: null,
  })
  const pendingUserMessageRef = useRef<PendingUserMessage | null>(pendingUserMessage)
  const inputRef = useRef(input)
  const draftVersionRef = useRef(0)
  const exitingRef = useRef(exiting)
  exitingRef.current = exiting
  const isCurrentSessionReadOnlyRef = useRef(false)
  const voiceDraftSnapshotRef = useRef<VoiceComposerDraftSnapshot | null>(null)
  const lastDeliveredVoiceSessionIdRef = useRef<string | null>(null)
  const setDraftInput = useCallback((next: React.SetStateAction<string>) => {
    draftVersionRef.current += 1
    setInput(next)
  }, [])
  const pendingImagesRef = useRef<ComposerPendingImage[]>(pendingImages)
  const loadSessionSeqRef = useRef(0)
  const runStartSeqRef = useRef(0)
  const panelFocusSourceIdRef = useRef(`agent-panel-${Math.random().toString(36).slice(2, 10)}`)
  const draftTextBySessionRef = useRef<Map<string, string>>(new Map())
  const draftImagesBySessionRef = useRef<Map<string, ComposerPendingImage[]>>(new Map())
  const attachmentUrlCacheRef = useRef<Map<string, string>>(new Map())
  const dragDepthRef = useRef(0)
  const autoSentContextKeyRef = useRef<string | null>(null)
  const userOverrodeSearchRoleRef = useRef(false)
  const userSelectedTargetRef = useRef(false)
  const userChangedTargetForSessionRef = useRef(false)
  const composerTargetChangeSeqRef = useRef(0)
  const activeProviderIdRef = useRef(activeProviderId)
  const activeProviderModelRef = useRef(activeProviderModel)
  const composerTargetRef = useRef(composerTarget)
  const reasoningEffortRef = useRef(reasoningEffort)
  const acpModeIdRef = useRef(acpModeId)
  const applyAcpModeSelectionRef = useRef<
    (modeId: string, opts?: { announce?: boolean }) => Promise<void>
  >(async () => undefined)
  const reasoningInitializedRef = useRef(false)
  const reasoningPopoverRef = useRef<HTMLDivElement>(null)
  const policyPopoverRef = useRef<HTMLDivElement>(null)
  const slashMenuOpenRef = useRef(false)
  const fileMentionMenuOpenRef = useRef(false)
  const fileSuggestSeqRef = useRef(0)
  const fileSuggestRootRef = useRef('')
  const composerBoxRef = useRef<HTMLDivElement>(null)
  const scrollEndRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const scrollSnapshotsRef = useRef<Map<string, SessionScrollSnapshot>>(new Map())
  const sessionDetailCacheRef = useRef<Map<string, AgentSessionDetail>>(new Map())
  const sessionViewCursorByIdRef = useRef<Map<string, AgentSessionViewCursor>>(new Map())
  const sessionPaginationByIdRef = useRef<Map<string, AgentSessionViewPagination>>(new Map())
  const [sessionPaginationById, setSessionPaginationById] = useState<
    Record<string, AgentSessionViewPagination>
  >({})
  const loadingOlderBySessionRef = useRef<Set<string>>(new Set())
  const [loadingOlderSessionIds, setLoadingOlderSessionIds] = useState<Record<string, boolean>>({})
  const toolCallDetailCacheRef = useRef<Map<string, AgentToolCallDetailPayload>>(new Map())
  const queuedMessagesRef = useRef<AgentQueuedPromptItem[]>(queuedMessages)
  queuedMessagesRef.current = queuedMessages
  const [keepAlivePool, setKeepAlivePool] = useState<KeepAliveSessionPool>(() =>
    activeSessionId
      ? { mountedIds: [activeSessionId], lruOrder: [activeSessionId] }
      : { mountedIds: [], lruOrder: [] }
  )
  const paneBodyContainerRef = useRef<HTMLDivElement>(null)
  const [paneBodyWidth, setPaneBodyWidth] = useState(0)

  useEffect(() => {
    const el = paneBodyContainerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let rafId: number | null = null
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect?.width ?? 0)
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null
          setPaneBodyWidth((prev) => (prev === w ? prev : w))
        })
      } else {
        setPaneBodyWidth((prev) => (prev === w ? prev : w))
      }
    })
    ro.observe(el)
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      ro.disconnect()
    }
  }, [])

  const paneState = useSessionPanesState({
    rpc,
    activeSessionId,
    active,
    exiting,
    variant: isHome ? 'home' : 'modal',
    containerWidth: paneBodyWidth,
  })
  const paneStateRef = useRef(paneState)
  paneStateRef.current = paneState
  const [paneLauncherOpen, setPaneLauncherOpen] = useState(false)
  const paneLauncherWrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setPaneLauncherOpen(false)
  }, [activeSessionId])

  useEffect(() => {
    if (!paneLauncherOpen) return
    const onDown = (e: MouseEvent) => {
      if (paneLauncherWrapRef.current && !paneLauncherWrapRef.current.contains(e.target as Node)) {
        setPaneLauncherOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [paneLauncherOpen])

  const handleChatOpenFile = useCallback((target: ChatFileLinkTarget) => {
    setPaneLauncherOpen(false)
    void paneStateRef.current.openFilePane({
      filePath: target.filePath,
      ...(target.baseFilePath ? { baseFilePath: target.baseFilePath } : {}),
      ...(target.startLine ? { startLine: target.startLine } : {}),
      ...(target.endLine ? { endLine: target.endLine } : {}),
    })
  }, [])

  const handleChatOpenCodeInPane = useCallback((info: { lang: string; code: string }) => {
    setPaneLauncherOpen(false)
    if (isMermaidCodeLanguage(info.lang)) {
      let hash = 0x811c9dc5
      for (let i = 0; i < info.code.length; i += 1) {
        hash ^= info.code.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
      }
      const idHash = (hash >>> 0).toString(16).padStart(8, '0')
      const lines = info.code.replace(/\r\n?/g, '\n').split('\n')
      let diagramType = ''
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line || line.startsWith('%%')) continue
        const m = /^([a-zA-Z][a-zA-Z0-9_-]*)/.exec(line)
        if (m) diagramType = m[1]
        break
      }
      void paneStateRef.current.openPane({
        paneId: `mermaid-${idHash}`,
        title: (diagramType ? `Mermaid 图表 · ${diagramType}` : 'Mermaid 图表').slice(0, 64),
        kind: 'markdown',
        content: wrapCodeInMarkdownFence('mermaid', info.code),
        focus: true,
      })
      return
    }
    const snippetId = `code-${info.lang ? info.lang.replace(/[^a-zA-Z0-9_-]/g, '') : 'snippet'}`
    void paneStateRef.current.openPane({
      paneId: snippetId.slice(0, 64),
      title: info.lang ? `${info.lang} 代码` : '代码片段',
      kind: 'code',
      code: info.code,
      ...(info.lang ? { language: info.lang } : {}),
      focus: true,
    })
  }, [])

  const handleChatOpenDiffInPane = useCallback(
    (info: {
      title: string
      filePath?: string
      unifiedDiff?: string
      before?: string
      after?: string
    }) => {
      setPaneLauncherOpen(false)
      const slug = (info.filePath || info.title || 'diff')
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/\.{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 44)
      void paneStateRef.current.openPane({
        paneId: `diff-${slug || 'patch'}`,
        title: (info.title || 'Diff').slice(0, 64),
        kind: 'diff',
        diffSource: info.unifiedDiff ? 'inline' : 'before-after',
        ...(info.filePath ? { filePath: info.filePath } : {}),
        ...(info.unifiedDiff ? { unifiedDiff: info.unifiedDiff } : {}),
        ...(info.before !== undefined ? { before: info.before } : {}),
        ...(info.after !== undefined ? { after: info.after } : {}),
        focus: true,
      })
    },
    []
  )

  const setSessionPagination = useCallback(
    (sessionId: string, pagination: AgentSessionViewPagination | undefined) => {
      const prev = sessionPaginationByIdRef.current.get(sessionId)
      if (!pagination) {
        if (prev === undefined) return
        sessionPaginationByIdRef.current.delete(sessionId)
        setSessionPaginationById((cur) => {
          if (!(sessionId in cur)) return cur
          const next = { ...cur }
          delete next[sessionId]
          return next
        })
        return
      }
      if (
        prev &&
        prev.totalEntryCount === pagination.totalEntryCount &&
        prev.loadedEntryCount === pagination.loadedEntryCount &&
        prev.olderEntryCount === pagination.olderEntryCount &&
        prev.hasOlder === pagination.hasOlder &&
        prev.oldestMessageId === pagination.oldestMessageId
      ) {
        return
      }
      sessionPaginationByIdRef.current.set(sessionId, pagination)
      setSessionPaginationById((cur) => ({ ...cur, [sessionId]: pagination }))
    },
    []
  )

  const cacheSessionDetail = useCallback((detail: AgentSessionDetail | null | undefined) => {
    if (!detail?.id) return
    const cache = sessionDetailCacheRef.current
    if (cache.has(detail.id)) cache.delete(detail.id)
    cache.set(detail.id, detail)
    const evicted: string[] = []
    while (cache.size > MAX_CACHED_SESSION_DETAILS) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
      sessionViewCursorByIdRef.current.delete(oldest)
      sessionPaginationByIdRef.current.delete(oldest)
      evicted.push(oldest)
    }
    if (evicted.length > 0) {
      setSessionPaginationById((cur) => {
        let next: Record<string, AgentSessionViewPagination> | null = null
        for (const id of evicted) {
          if (id in cur) {
            if (!next) next = { ...cur }
            delete next[id]
          }
        }
        return next ?? cur
      })
    }
  }, [])

  const touchKeepAlive = useCallback((sessionId: string | null | undefined) => {
    if (!sessionId) return
    setKeepAlivePool((prev) =>
      touchKeepAliveSessionPool(prev, sessionId, MAX_KEEP_ALIVE_SESSIONS)
    )
  }, [])

  const evictSessionsFromCache = useCallback((ids: Iterable<string>) => {
    const idSet = new Set(ids)
    if (idSet.size === 0) return
    for (const sid of idSet) {
      sessionDetailCacheRef.current.delete(sid)
      sessionViewCursorByIdRef.current.delete(sid)
      sessionPaginationByIdRef.current.delete(sid)
      loadingOlderBySessionRef.current.delete(sid)
      scrollSnapshotsRef.current.delete(sid)
      const prefix = `${sid}:`
      for (const k of [...toolCallDetailCacheRef.current.keys()]) {
        if (k.startsWith(prefix)) toolCallDetailCacheRef.current.delete(k)
      }
    }
    setSessionPaginationById((cur) => {
      let next: Record<string, AgentSessionViewPagination> | null = null
      for (const sid of idSet) {
        if (sid in cur) {
          if (!next) next = { ...cur }
          delete next[sid]
        }
      }
      return next ?? cur
    })
    setLoadingOlderSessionIds((cur) => {
      let next: Record<string, boolean> | null = null
      for (const sid of idSet) {
        if (sid in cur) {
          if (!next) next = { ...cur }
          delete next[sid]
        }
      }
      return next ?? cur
    })
    setKeepAlivePool((prev) => removeFromKeepAliveSessionPool(prev, idSet))
  }, [])

  const loadToolCallDetail = useCallback(
    async (
      sessionId: string,
      toolCallId: string
    ): Promise<AgentToolCallDetailPayload | null> => {
      if (!sessionId || !toolCallId) return null
      const key = `${sessionId}:${toolCallId}`
      const cache = toolCallDetailCacheRef.current
      const hit = cache.get(key)
      if (hit) {
        cache.delete(key)
        cache.set(key, hit)
        return hit
      }
      const res = await rpc
        .invoke<AgentToolCallDetailPayload | null>(
          'agent.getToolCallDetail',
          sessionId,
          toolCallId
        )
        .catch(() => null)
      if (res) {
        if (cache.has(key)) cache.delete(key)
        cache.set(key, res)
        while (cache.size > 128) {
          const oldest = cache.keys().next().value
          if (oldest === undefined) break
          cache.delete(oldest)
        }
      }
      return res
    },
    [rpc]
  )

  useEffect(() => {
    if (!activeSession?.id) return
    cacheSessionDetail(activeSession)
    touchKeepAlive(activeSession.id)
  }, [activeSession, cacheSessionDetail, touchKeepAlive])

  activeSessionIdRef.current = activeSessionId
  activeSessionRef.current = activeSession
  sessionsRef.current = sessions
  pendingApprovalsRef.current = pendingApprovals
  pendingQuestionsRef.current = pendingQuestions
  agentConfigRef.current = agentConfig
  agentStatusRef.current = agentStatus
  const flushDraftImmediate = useCallback((next: StreamingDraft | null) => {
    if (draftRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(draftRafRef.current)
      draftRafRef.current = null
    }
    pendingDraftRef.current = next
    draftRef.current = next
    setDraft(next)
  }, [])

  const scheduleStreamingDraftCommit = useCallback((next: StreamingDraft | null) => {
    pendingDraftRef.current = next
    draftRef.current = next
    // 面板隐藏在后台（deck 露边态或 router-viewer 态）时暂停高频 UI 重绘，重新激活时从快照同步
    if (!activePropRef.current) return
    if (typeof requestAnimationFrame !== 'function') {
      setDraft(next)
      return
    }
    if (draftRafRef.current !== null) return
    draftRafRef.current = requestAnimationFrame(() => {
      draftRafRef.current = null
      if (activePropRef.current) {
        setDraft(pendingDraftRef.current)
      }
    })
  }, [])

  useEffect(() => {
    if (active && draft !== pendingDraftRef.current) {
      setDraft(pendingDraftRef.current)
    }
  }, [active, draft])

  useEffect(() => {
    return () => {
      if (draftRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(draftRafRef.current)
        draftRafRef.current = null
      }
    }
  }, [])
  pendingUserMessageRef.current = pendingUserMessage
  inputRef.current = input
  pendingImagesRef.current = pendingImages
  activeProviderIdRef.current = activeProviderId
  activeProviderModelRef.current = activeProviderModel
  composerTargetRef.current = composerTarget
  reasoningEffortRef.current = reasoningEffort
  if (activeSession?.groupId && !activeSession.tabArchived) {
    activeTabByGroupRef.current.set(activeSession.groupId, activeSession.id)
  }

  const updateSwitcherState = useCallback((next: SessionSwitcherState) => {
    switcherStateRef.current = next
    setSwitcherState(next)
  }, [])

  const touchSessionVisit = useCallback((sessionId: string) => {
    const nextTs = Math.max(Date.now(), visitClockRef.current + 1)
    visitClockRef.current = nextTs
    sessionVisitTimesRef.current.set(sessionId, nextTs)
  }, [])

  useEffect(() => {
    if (prevVisitedSessionIdRef.current === activeSessionId) return
    if (prevVisitedSessionIdRef.current) touchSessionVisit(prevVisitedSessionIdRef.current)
    if (activeSessionId) touchSessionVisit(activeSessionId)
    prevVisitedSessionIdRef.current = activeSessionId
  }, [activeSessionId, touchSessionVisit])

  const isSearchRoleSession = useCallback(
    () => initialContext?.role === 'search' && !userOverrodeSearchRoleRef.current,
    [initialContext?.role]
  )

  const openAgentSettings = useCallback(
    (tab?: AgentSettingsTab) => {
      void rpc.invoke('shell.openAgentSettings', tab ? { tab } : undefined).catch(() => undefined)
    },
    [rpc]
  )

  const showNotice = useCallback((msg: string) => {
    setInlineNotice(msg)
  }, [])

  useEffect(() => {
    if (!inlineNotice) return
    const timer = setTimeout(() => setInlineNotice(null), 3200)
    return () => clearTimeout(timer)
  }, [inlineNotice])

  const refreshSessions = useCallback((): Promise<AgentSessionMeta[]> => {
    if (refreshSessionsInFlightRef.current) {
      refreshSessionsPendingRef.current = true
      return refreshSessionsInFlightRef.current
    }
    const run = (async (): Promise<AgentSessionMeta[]> => {
      let latest: AgentSessionMeta[] = sessionsRef.current
      do {
        refreshSessionsPendingRef.current = false
        const [list, wsList] = await Promise.all([
          rpc.invoke<AgentSessionMeta[]>('agent.listSessions').catch(() => []),
          rpc.invoke<AgentWorkspace[]>('agent.listWorkspaces').catch(() => []),
        ])
        if (Array.isArray(list)) {
          latest = list
          setSessions((prev) => (areSessionMetasEqual(prev, list) ? prev : list))
        }
        if (Array.isArray(wsList)) {
          setWorkspaces((prev) => (areWorkspacesEqual(prev, wsList) ? prev : wsList))
        }
      } while (refreshSessionsPendingRef.current)
      return latest
    })().finally(() => {
      if (refreshSessionsInFlightRef.current === run) {
        refreshSessionsInFlightRef.current = null
      }
    })
    refreshSessionsInFlightRef.current = run
    return run
  }, [rpc])

  const getCachedAttachmentUrl = useCallback((sessionId: string, attachmentId: string) => {
    if (!sessionId || !attachmentId) return undefined
    return attachmentUrlCacheRef.current.get(`${sessionId}:${attachmentId}`)
  }, [])

  const loadAttachmentUrl = useCallback(
    async (sessionId: string, attachmentId: string): Promise<string | null> => {
      if (!sessionId || !attachmentId) return null
      const key = `${sessionId}:${attachmentId}`
      const cached = attachmentUrlCacheRef.current.get(key)
      if (cached) return cached
      const res = await rpc
        .invoke<AgentImageAttachmentData | null>(
          'agent.readImageAttachment',
          sessionId,
          attachmentId
        )
        .catch(() => null)
      if (res?.dataUrl) {
        attachmentUrlCacheRef.current.set(key, res.dataUrl)
        return res.dataUrl
      }
      return null
    },
    [rpc]
  )

  const mergeIncomingImages = useCallback(
    (items: ComposerPendingImage[]) => {
      if (items.length === 0) return
      const res = validateAndMergePendingImages(pendingImagesRef.current, items)
      pendingImagesRef.current = res.next
      setPendingImages(res.next)
      if (res.error) showNotice(res.error)
    },
    [showNotice]
  )

  const handleRemovePendingImage = useCallback((id: string) => {
    setPendingImages((prev) => {
      const next = prev.filter((img) => img.id !== id)
      pendingImagesRef.current = next
      return next
    })
  }, [])

  const ingestImageFiles = useCallback(
    async (files: readonly File[]) => {
      const accepted: ComposerPendingImage[] = []
      const errors: string[] = []
      for (const file of files) {
        if (!inferImageMimeType(file.name || '', file.type)) continue
        try {
          accepted.push(await readImageFileToPending(file))
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err))
        }
      }
      if (accepted.length > 0) mergeIncomingImages(accepted)
      if (errors.length > 0) showNotice(errors[0])
    },
    [mergeIncomingImages, showNotice]
  )

  const switchDraftForSession = useCallback((nextSessionId: string | null) => {
    const prevKey = activeSessionIdRef.current ?? DRAFT_NEW_KEY
    const nextKey = nextSessionId ?? DRAFT_NEW_KEY
    if (prevKey === nextKey) return
    draftTextBySessionRef.current.set(prevKey, inputRef.current)
    draftImagesBySessionRef.current.set(prevKey, pendingImagesRef.current)
    const restored = draftTextBySessionRef.current.get(nextKey) ?? ''
    const restoredImgs = draftImagesBySessionRef.current.get(nextKey) ?? []
    setDraftInput(restored)
    setPendingImages(restoredImgs)
    pendingImagesRef.current = restoredImgs
    setCursorPos(restored.length)
    setSlashDismissed(false)
    setFileMentionDismissed(false)
  }, [])

  const persistComposerSelection = useCallback(
    (sel: LastComposerSelection) => {
      const normalized: LastComposerSelection = {
        ...sel,
        updatedAt: sel.updatedAt ?? Date.now(),
      }
      writeStoredComposerSelection(normalized)
      void rpc
        .invoke<AgentConfig>('agent.updateConfig', {
          lastComposerSelection: normalized,
          ...(normalized.reasoningEffort ? { defaultReasoningEffort: normalized.reasoningEffort } : {}),
        })
        .then((cfg) => {
          if (cfg) setAgentConfig(cfg)
        })
        .catch(() => undefined)
    },
    [rpc]
  )

  const persistRouterSessionTarget = useCallback(
    (
      target: ComposerTarget,
      opts?: { modeId?: string; reasoningEffort?: string; explicitReasoningChange?: boolean }
    ) => {
      const curSession = activeSessionRef.current
      if (
        !curSession ||
        curSession.sessionKind !== 'router' ||
        curSession.archived ||
        curSession.tabArchived
      ) {
        return false
      }
      const targetSessionId = curSession.id
      const prevRuntimeId =
        curSession.providerKind === 'acp' && curSession.providerId
          ? curSession.providerId
          : curSession.runtimeId
      const runtimeId = target.providerKind === 'acp' ? target.providerId : 'builtin'
      const providerKind: 'llm' | 'acp' = runtimeId === 'builtin' ? 'llm' : 'acp'
      const providerId =
        runtimeId === 'builtin' ? (target.providerId?.trim() || undefined) : runtimeId
      const runtimeChanged = Boolean(prevRuntimeId && prevRuntimeId !== runtimeId)
      const providerChanged =
        runtimeChanged || (runtimeId === 'builtin' && providerId !== curSession.providerId)
      const modelId =
        target.providerKind === 'acp'
          ? (target.modelId?.trim() || 'default')
          : (target.modelId?.trim() || undefined)
      const clearModelId = target.providerKind === 'llm' && providerChanged && !modelId

      let reasoningEffortPatch: string | undefined
      let clearReasoningEffort = false
      if (opts?.explicitReasoningChange) {
        if (opts.reasoningEffort && opts.reasoningEffort !== 'default') {
          reasoningEffortPatch = opts.reasoningEffort.trim()
        } else {
          clearReasoningEffort = true
        }
      } else if (providerChanged) {
        clearReasoningEffort = true
        reasoningEffortRef.current = 'default'
        setReasoningEffort('default')
      }

      const modeId =
        runtimeId === 'builtin'
          ? undefined
          : runtimeChanged
            ? (opts?.modeId?.trim() || undefined)
            : (opts?.modeId?.trim() || curSession.modeId?.trim() || undefined)
      const clearModeId = runtimeId === 'builtin' || (runtimeChanged && !modeId)

      const seq = ++composerTargetChangeSeqRef.current
      const applyOptimistic = <T extends AgentSessionMeta>(base: T): T => {
        const next: T = {
          ...base,
          runtimeId,
          providerKind,
          routerTargetOverridden: true,
        }
        if (providerId) next.providerId = providerId
        else delete next.providerId
        if (modelId !== undefined) next.modelId = modelId
        else if (clearModelId) delete next.modelId
        if (reasoningEffortPatch !== undefined) next.reasoningEffort = reasoningEffortPatch
        else if (clearReasoningEffort) delete next.reasoningEffort
        if (modeId !== undefined) next.modeId = modeId
        else if (clearModeId) delete next.modeId
        return next
      }

      const optimisticDetail = applyOptimistic(curSession)
      activeSessionRef.current = optimisticDetail
      setActiveSession(optimisticDetail)
      setSessions((prev) =>
        prev.map((s) => (s.id === targetSessionId ? applyOptimistic(s) : s))
      )

      const patch = {
        runtimeId,
        providerKind,
        providerId,
        ...(modelId !== undefined ? { modelId } : {}),
        clearModelId,
        ...(reasoningEffortPatch !== undefined ? { reasoningEffort: reasoningEffortPatch } : {}),
        clearReasoningEffort,
        ...(modeId !== undefined ? { modeId } : {}),
        clearModeId,
        routerTargetOverridden: true,
      }
      void rpc
        .invoke<AgentSessionMeta | null>('agent.updateSessionTarget', targetSessionId, patch)
        .then((updatedMeta) => {
          if (
            updatedMeta &&
            composerTargetChangeSeqRef.current === seq &&
            activeSessionIdRef.current === targetSessionId
          ) {
            setSessions((prev) =>
              prev.map((s) => (s.id === targetSessionId ? { ...s, ...updatedMeta } : s))
            )
            userChangedTargetForSessionRef.current = false
          }
        })
        .catch(() => {
          // 保持 userChangedTargetForSessionRef.current = true，以便后续重试与防回退
        })
      return true
    },
    [rpc]
  )

  const handleRefreshRemainingQuota = useCallback(async () => {
    if (loadingQuotas) return
    const target = composerTargetRef.current
    const targetKey = target.providerId ? `${target.providerKind}:${target.providerId}` : undefined
    setLoadingQuotas(true)
    try {
      const snap = await rpc
        .invoke<RemainingQuotasSnapshot>('agent.getRemainingQuotas', {
          refresh: true,
          ...(targetKey ? { providerKey: targetKey } : {}),
        })
        .catch(() => null)
      if (snap) setRemainingQuotas(snap)
    } finally {
      setLoadingQuotas(false)
    }
  }, [rpc, loadingQuotas])

  const loadOlderMessagesForSession = useCallback(
    async (sessionId: string) => {
      if (!sessionId || loadingOlderBySessionRef.current.has(sessionId)) return
      const pagination = sessionPaginationByIdRef.current.get(sessionId)
      const curDetail =
        activeSessionRef.current?.id === sessionId
          ? activeSessionRef.current
          : sessionDetailCacheRef.current.get(sessionId)
      const beforeMessageId = curDetail?.messages[0]?.id ?? pagination?.oldestMessageId
      if (!pagination?.hasOlder || !beforeMessageId) return

      loadingOlderBySessionRef.current.add(sessionId)
      setLoadingOlderSessionIds((cur) => (cur[sessionId] ? cur : { ...cur, [sessionId]: true }))
      try {
        const res = await rpc
          .invoke<AgentSessionOlderMessagesResult | null>('agent.getSessionOlderMessages', sessionId, {
            beforeMessageId,
            limitEntries: LOAD_EARLIER_BATCH_SIZE,
          })
          .catch(() => null)
        if (!res || !sessionPaginationByIdRef.current.has(sessionId)) return
        const latestDetail =
          activeSessionRef.current?.id === sessionId
            ? activeSessionRef.current
            : sessionDetailCacheRef.current.get(sessionId)
        if (!latestDetail) return
        const { detail: mergedDetail, pagination: nextPagination } = prependOlderMessagesToSession(
          latestDetail,
          res
        )
        setSessionPagination(sessionId, nextPagination)
        cacheSessionDetail(mergedDetail)
        if (activeSessionIdRef.current === sessionId) {
          activeSessionRef.current = mergedDetail
          setActiveSession(mergedDetail)
        }
      } finally {
        loadingOlderBySessionRef.current.delete(sessionId)
        setLoadingOlderSessionIds((cur) => {
          if (!(sessionId in cur)) return cur
          const next = { ...cur }
          delete next[sessionId]
          return next
        })
      }
    },
    [rpc, cacheSessionDetail, setSessionPagination]
  )

  const loadSession = useCallback(
    async (sessionId: string, opts?: { switchedFromCache?: boolean }) => {
      setSelectedArchivedSubrouterId(null)
      const seq = ++loadSessionSeqRef.current
      const runStartSeqBefore = runStartSeqRef.current
      const reqCursor = sessionViewCursorByIdRef.current.get(sessionId)
      const savedSnap = scrollSnapshotsRef.current.get(sessionId)
      const sliceOpts: AgentSessionViewOptions = {
        limitEntries: INITIAL_VISIBLE_ENTRIES,
        ...(savedSnap && !savedSnap.pinnedToBottom && savedSnap.anchorEntryId
          ? { anchorEntryId: savedSnap.anchorEntryId }
          : {}),
      }
      const viewOpts: AgentSessionViewOptions = {
        ...sliceOpts,
        ...(reqCursor ? { cursor: reqCursor } : {}),
      }
      const [viewOrFallback, snap, queue] = await Promise.all([
        rpc
          .invoke<AgentSessionViewResult | null>('agent.getSessionView', sessionId, viewOpts)
          .catch(() => undefined),
        rpc
          .invoke<AgentActiveRunSnapshot | null>('agent.getActiveRunSnapshot', sessionId)
          .catch(() => null),
        rpc
          .invoke<AgentQueuedPromptItem[]>('agent.listSessionQueue', sessionId)
          .catch(() => []),
      ])
      if (seq !== loadSessionSeqRef.current) return
      let detail: AgentSessionDetail | null = null
      let incomingPagination: AgentSessionViewPagination | undefined
      let viewUnchanged = false
      let usedLegacyFullFetch = false
      if (viewOrFallback === undefined) {
        usedLegacyFullFetch = true
        detail = await rpc
          .invoke<AgentSessionDetail | null>('agent.getSession', sessionId)
          .catch(() => null)
        if (seq !== loadSessionSeqRef.current) return
      } else if (viewOrFallback === null) {
        detail = null
      } else if (viewOrFallback.unchanged) {
        const cached = sessionDetailCacheRef.current.get(sessionId)
        if (cached) {
          detail = cached
          incomingPagination = sessionPaginationByIdRef.current.get(sessionId)
          viewUnchanged = true
          sessionViewCursorByIdRef.current.set(sessionId, viewOrFallback.cursor)
        } else {
          const refetched = await rpc
            .invoke<AgentSessionViewResult | null>('agent.getSessionView', sessionId, sliceOpts)
            .catch(() => null)
          if (seq !== loadSessionSeqRef.current) return
          if (refetched && refetched.detail) {
            detail = refetched.detail
            incomingPagination = refetched.pagination
            sessionViewCursorByIdRef.current.set(detail.id, refetched.cursor)
          }
        }
      } else if (viewOrFallback.detail) {
        detail = viewOrFallback.detail
        incomingPagination = viewOrFallback.pagination
        sessionViewCursorByIdRef.current.set(detail.id, viewOrFallback.cursor)
      }
      if (!detail) {
        setSessionPagination(sessionId, undefined)
        return
      }
      if (usedLegacyFullFetch) {
        setSessionPagination(detail.id, undefined)
      } else if (!viewUnchanged) {
        const cachedForMerge =
          sessionDetailCacheRef.current.get(detail.id) ??
          (activeSessionRef.current?.id === detail.id ? activeSessionRef.current : null)
        const merged = mergeSessionViewWithCachedOlder({
          cachedDetail: cachedForMerge,
          cachedPagination: sessionPaginationByIdRef.current.get(detail.id),
          incomingDetail: detail,
          incomingPagination,
        })
        detail = merged.detail
        setSessionPagination(detail.id, merged.pagination)
      }
      const resolvedDetail: AgentSessionDetail = detail
      {
        const isSameSession = detail.id === activeSessionIdRef.current
        const didSwitch = !isSameSession || Boolean(opts?.switchedFromCache)
        const preserveUserSelection = !didSwitch && userChangedTargetForSessionRef.current
        if (!isSameSession) {
          userChangedTargetForSessionRef.current = false
          switchDraftForSession(detail.id)
          setPendingUserMessage(null)
          setErrorBanner(null)
        }
        setActiveSessionId(detail.id)
        activeSessionIdRef.current = detail.id
        const canClearUnread =
          active &&
          !exiting &&
          Boolean(detail.unread) &&
          (didSwitch || typeof document === 'undefined' || document.hasFocus())
        const nextDetail = canClearUnread ? { ...detail, unread: undefined } : detail
        if (canClearUnread) {
          const prevCur = sessionViewCursorByIdRef.current.get(detail.id)
          if (prevCur) {
            sessionViewCursorByIdRef.current.set(detail.id, { ...prevCur, unread: false })
          }
        }
        cacheSessionDetail(nextDetail)
        touchKeepAlive(detail.id)
        if (
          !(
            isSameSession &&
            (viewUnchanged || isSessionDetailEquivalent(activeSessionRef.current, nextDetail))
          )
        ) {
          setActiveSession(nextDetail)
        }
        if (detail.groupId && !detail.tabArchived) {
          activeTabByGroupRef.current.set(detail.groupId, detail.id)
        }
        if (canClearUnread) {
          void rpc.invoke('agent.markSessionRead', detail.id).catch(() => undefined)
          setSessions((prev) =>
            prev.map((s) => (s.id === resolvedDetail.id ? { ...s, unread: undefined } : s))
          )
        }
        const nextQueue = Array.isArray(queue) ? queue : []
        if (nextQueue.length > 0 || queuedMessagesRef.current.length > 0) {
          setQueuedMessages(nextQueue)
        }
        if (snap) {
          const curDraft = pendingDraftRef.current
          const nextBlocks =
            curDraft &&
            curDraft.runId === snap.runId &&
            isDraftRicher(curDraft.blocks, snap.blocks)
              ? curDraft.blocks
              : snap.blocks
          flushDraftImmediate({
            runId: snap.runId,
            sessionId: snap.sessionId,
            runtimeId: snap.runtimeId,
            startedAt: snap.startedAt,
            blocks: nextBlocks,
          })
        } else if (!isSameSession || runStartSeqRef.current === runStartSeqBefore) {
          flushDraftImmediate(null)
        }
        const lastMsg = detail.messages[detail.messages.length - 1]
        if (lastMsg?.kind === 'error') {
          setErrorBanner(null)
        }
        setPendingUserMessage((cur) => {
          if (!cur) return null
          const lastUser = [...resolvedDetail.messages].reverse().find((m) => m.role === 'user')
          if (!lastUser) return cur
          const sameText = lastUser.content.trim() === cur.content.trim()
          const curAttIds = (cur.attachments ?? []).map((a) => a.id)
          const lastAttIds = (lastUser.attachments ?? []).map((a) => a.id)
          const sameAttachments =
            curAttIds.length === lastAttIds.length &&
            curAttIds.every((id) => lastAttIds.includes(id))
          if (sameText && sameAttachments && lastUser.createdAt >= cur.createdAt - 5000) {
            return null
          }
          return cur
        })
        if (!preserveUserSelection) {
          const lastSameRuntimeModel = [...detail.messages]
            .reverse()
            .find(
              (m) =>
                m.role === 'assistant' &&
                m.model &&
                (m.runtimeId
                  ? m.runtimeId === resolvedDetail.runtimeId
                  : resolvedDetail.runtimeId === 'builtin')
            )?.model
          const defaultEffort =
            detail.sessionKind === 'router'
              ? 'default'
              : (agentConfigRef.current?.lastComposerSelection?.reasoningEffort ??
                agentConfigRef.current?.defaultReasoningEffort ??
                'default')
          if (detail.providerKind === 'acp' && detail.providerId) {
            userSelectedTargetRef.current = true
            setComposerTarget({
              providerKind: 'acp',
              providerId: detail.providerId,
              modelId: detail.modelId || lastSameRuntimeModel || 'default',
            })
            const nextEffort = detail.reasoningEffort || defaultEffort
            reasoningEffortRef.current = nextEffort
            setReasoningEffort(nextEffort)
            const nextMode =
              detail.modeId ||
              agentConfigRef.current?.defaultModeByRuntime?.[detail.providerId] ||
              ''
            acpModeIdRef.current = nextMode
            setAcpModeId(nextMode)
          } else if (detail.providerKind === 'llm' && detail.providerId) {
            userSelectedTargetRef.current = true
            setComposerTarget({
              providerKind: 'llm',
              providerId: detail.providerId,
              modelId: detail.modelId || lastSameRuntimeModel || activeProviderModelRef.current,
            })
            const nextEffort = detail.reasoningEffort || defaultEffort
            reasoningEffortRef.current = nextEffort
            setReasoningEffort(nextEffort)
            acpModeIdRef.current = ''
            setAcpModeId('')
          } else if (detail.runtimeId && detail.runtimeId !== 'builtin') {
            userSelectedTargetRef.current = true
            setComposerTarget({
              providerKind: 'acp',
              providerId: detail.runtimeId,
              modelId: detail.modelId || lastSameRuntimeModel || 'default',
            })
            const nextEffort = detail.reasoningEffort || defaultEffort
            reasoningEffortRef.current = nextEffort
            setReasoningEffort(nextEffort)
            const nextMode =
              detail.modeId ||
              agentConfigRef.current?.defaultModeByRuntime?.[detail.runtimeId] ||
              ''
            acpModeIdRef.current = nextMode
            setAcpModeId(nextMode)
          } else {
            setComposerTarget((prev) =>
              prev.providerKind === 'llm'
                ? { ...prev, modelId: resolvedDetail.modelId || lastSameRuntimeModel || prev.modelId }
                : {
                    providerKind: 'llm',
                    providerId: activeProviderIdRef.current,
                    modelId: resolvedDetail.modelId || lastSameRuntimeModel || activeProviderModelRef.current,
                  }
            )
            const nextEffort = detail.reasoningEffort || defaultEffort
            reasoningEffortRef.current = nextEffort
            setReasoningEffort(nextEffort)
            acpModeIdRef.current = ''
            setAcpModeId('')
          }
        }
      }
    },
    [rpc, switchDraftForSession, setSessionPagination]
  )

  const refreshMeta = useCallback(async () => {
    const [provList, activeProv, cfg, st, aprs, qs, mems, mergedCfg] = await Promise.all([
      rpc.invoke<LlmProviderConfig[]>('llm.listProviders').catch(() => []),
      rpc.invoke<LlmProviderConfig | null>('llm.getActiveProvider').catch(() => null),
      rpc.invoke<AgentConfig>('agent.getConfig').catch(() => null),
      rpc.invoke<AgentStatusSummary>('agent.getStatus').catch(() => null),
      rpc.invoke<AgentApprovalRequest[]>('agent.listPendingApprovals').catch(() => []),
      rpc.invoke<AgentQuestionRequest[]>('agent.listPendingQuestions').catch(() => []),
      rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => []),
      rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null),
    ])
    if (mergedCfg?.deck) setDeckConfig(mergedCfg.deck)
    if (Array.isArray(provList)) setProviders(provList)
    if (activeProv) {
      setActiveProviderId(activeProv.id)
      setActiveProviderModel(activeProv.model)
    } else {
      setActiveProviderId('')
      setActiveProviderModel('')
    }
    if (cfg) {
      setAgentConfig(cfg)
      agentConfigRef.current = cfg
      if (!reasoningInitializedRef.current) {
        reasoningInitializedRef.current = true
        const restoredEffort =
          cfg.lastComposerSelection?.reasoningEffort ||
          cfg.defaultReasoningEffort ||
          'default'
        reasoningEffortRef.current = restoredEffort
        setReasoningEffort(restoredEffort)
      }
    }

    const enabledLlms = (Array.isArray(provList) ? provList : []).filter((p) => p.enabled !== false)
    const enabledAcps = Object.entries(cfg?.externalRuntimes ?? {})
      .filter(([, entry]) => isLocalAgentRuntimeConfig(entry) && entry.enabled)
      .sort(([a], [b]) => {
        const ai = BUILTIN_ACP_AGENT_IDS.indexOf(a as (typeof BUILTIN_ACP_AGENT_IDS)[number])
        const bi = BUILTIN_ACP_AGENT_IDS.indexOf(b as (typeof BUILTIN_ACP_AGENT_IDS)[number])
        if (ai >= 0 && bi >= 0) return ai - bi
        if (ai >= 0) return -1
        if (bi >= 0) return 1
        return a.localeCompare(b)
      })
    const pickFallbackTarget = (): ComposerTarget => {
      const savedTarget = resolveEnabledSavedComposerTarget(
        cfg?.lastComposerSelection,
        enabledLlms,
        enabledAcps
      )
      if (savedTarget) return savedTarget
      if (activeProv && activeProv.enabled !== false) {
        return { providerKind: 'llm', providerId: activeProv.id, modelId: activeProv.model }
      }
      if (enabledLlms.length > 0) {
        return {
          providerKind: 'llm',
          providerId: enabledLlms[0].id,
          modelId: enabledLlms[0].model,
        }
      }
      if (enabledAcps.length > 0) {
        return { providerKind: 'acp', providerId: enabledAcps[0][0], modelId: 'default' }
      }
      return {
        providerKind: 'llm',
        providerId: '',
        modelId: '',
      }
    }
    const cur = composerTargetRef.current
    const isCurEnabled =
      cur.providerKind === 'llm'
        ? enabledLlms.some((p) => p.id === cur.providerId)
        : enabledAcps.some(([id]) => id === cur.providerId)

    const searchBinding = cfg?.agents?.searchAgent
    const isSearchBindingEnabled = Boolean(
      searchBinding?.providerId &&
        (searchBinding.providerKind === 'llm'
          ? enabledLlms.some((p) => p.id === searchBinding.providerId)
          : enabledAcps.some(([id]) => id === searchBinding.providerId))
    )
    if (
      shouldApplySearchAgentInRefreshMeta({
        isSearchRole: isSearchRoleSession(),
        hasSearchAgentProvider: isSearchBindingEnabled,
        searchRouterId: searchBinding?.routerId,
        activeSession: activeSessionRef.current,
        userChangedTarget: userChangedTargetForSessionRef.current,
      }) &&
      searchBinding
    ) {
      const nextTarget: ComposerTarget = {
        providerKind: searchBinding.providerKind,
        providerId: searchBinding.providerId,
        modelId: searchBinding.modelId || (searchBinding.providerKind === 'acp' ? 'default' : ''),
      }
      composerTargetRef.current = nextTarget
      setComposerTarget(nextTarget)
      setReasoningEffort(searchBinding.reasoningEffort ?? 'default')
    } else if (!userSelectedTargetRef.current || !isCurEnabled) {
      const fallback = pickFallbackTarget()
      setComposerTarget(fallback)
      if (fallback.providerKind === 'acp' && !acpModeIdRef.current) {
        const nextMode =
          cfg?.defaultModeByRuntime?.[fallback.providerId] ||
          (cfg?.lastComposerSelection?.providerKind === 'acp' &&
          cfg.lastComposerSelection.providerId === fallback.providerId
            ? (cfg.lastComposerSelection.modeId ?? '')
            : '')
        if (nextMode) {
          acpModeIdRef.current = nextMode
          setAcpModeId(nextMode)
        }
      }
    }
    if (st) setAgentStatus(st)
    if (Array.isArray(aprs)) setPendingApprovals(aprs)
    if (Array.isArray(qs)) {
      setPendingQuestions(qs)
      setQuestionDrafts((prev) => {
        let next: Record<string, Record<string, AgentQuestionValue>> | null = null
        for (const q of qs) {
          if (!prev[q.questionId]) {
            if (!next) next = { ...prev }
            next[q.questionId] = buildDefaultQuestionValues(q)
          }
        }
        return next ?? prev
      })
    }
    if (Array.isArray(mems)) setMemories(mems)
    return { enabledLlms, enabledAcps }
  }, [rpc, isSearchRoleSession])

  const refreshRouterStatus = useCallback(async () => {
    const st = await rpc.invoke<RouterStatusSummary | null>('router.getStatus').catch(() => null)
    if (st && Array.isArray(st.routers)) setRouterStatus(st)
  }, [rpc])

  const refreshRouters = useCallback(async () => {
    const [rList, st] = await Promise.all([
      rpc.invoke<RouterAgentConfig[]>('router.list').catch(() => []),
      rpc.invoke<RouterStatusSummary | null>('router.getStatus').catch(() => null),
    ])
    if (Array.isArray(rList)) setRouters(rList)
    if (st && Array.isArray(st.routers)) setRouterStatus(st)
  }, [rpc])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [list, meta] = await Promise.all([
        refreshSessions(),
        refreshMeta(),
        refreshRouters(),
        rpc
          .invoke<RemainingQuotasSnapshot>('agent.getRemainingQuotas', { cacheOnly: true })
          .then((snap) => {
            if (!cancelled && snap) setRemainingQuotas(snap)
          })
          .catch(() => undefined),
      ])
      if (cancelled) return
      const skipAutoSelect =
        initialContext?.role === 'search' && Boolean(initialContext.autoSend)
      if (!skipAutoSelect && list.length > 0 && !activeSessionIdRef.current) {
        const preferred =
          list.find((s) => !s.archived && !s.tabArchived && s.sessionKind !== 'router') ??
          list.find((s) => !s.archived && !s.tabArchived)
        if (preferred) {
          await loadSession(preferred.id)
          if (cancelled) return
          const override = resolveStartupSavedComposerOverride({
            saved: agentConfigRef.current?.lastComposerSelection,
            preferred,
            enabledLlms: meta.enabledLlms,
            enabledAcps: meta.enabledAcps,
            defaultModeByRuntime: agentConfigRef.current?.defaultModeByRuntime,
          })
          if (override) {
            userChangedTargetForSessionRef.current = true
            userSelectedTargetRef.current = true
            composerTargetRef.current = override.target
            setComposerTarget(override.target)
            reasoningEffortRef.current = override.reasoningEffort
            setReasoningEffort(override.reasoningEffort)
            acpModeIdRef.current = override.modeId
            setAcpModeId(override.modeId)
          }
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [rpc, refreshSessions, refreshMeta, refreshRouters, loadSession, initialContext?.role, initialContext?.autoSend])

  const reconcileActiveSessionWithMetaList = useCallback(
    (latest: AgentSessionMeta[], ev?: AgentSessionsUpdatedEvent | null) => {
      const curId = activeSessionIdRef.current
      if (!curId) return
      const curMeta = latest.find((s) => s.id === curId)
      if (
        !curMeta ||
        (ev?.reason === 'tab-archived' && ev.sessionId === curId && curMeta.tabArchived)
      ) {
        if (!curMeta) {
          const fallback =
            latest.find((s) => !s.archived && !s.tabArchived && s.sessionKind !== 'router') ??
            latest.find((s) => !s.archived && !s.tabArchived)
          if (fallback) {
            void loadSession(fallback.id)
          } else {
            loadSessionSeqRef.current += 1
            activeSessionIdRef.current = null
            activeSessionRef.current = null
            setActiveSessionId(null)
            setActiveSession(null)
          }
        } else if (curMeta.tabArchived && ev?.reason === 'tab-archived' && ev.sessionId === curId) {
          const tabs = getGroupTabs(
            sessionsRef.current.length > 0 ? sessionsRef.current : latest,
            curMeta.groupId ?? curId,
            curMeta
          )
          const nextId =
            resolveNextTabAfterArchive(tabs.activeTabs, curId) ??
            latest.find(
              (s) =>
                s.groupId === curMeta.groupId && !s.archived && !s.tabArchived && s.id !== curId
            )?.id
          if (nextId) void loadSession(nextId)
        }
        return
      }
      if (
        activeSessionRef.current?.id === curMeta.id &&
        curMeta.messageCount < activeSessionRef.current.messageCount &&
        !pendingDraftRef.current
      ) {
        void loadSession(curMeta.id)
        return
      }
      // 不抢夺焦点，仅同步当前会话/组元信息字段
      setActiveSession((cur) => {
        if (!cur || cur.id !== curMeta.id) return cur
        const changed =
          cur.title !== curMeta.title ||
          cur.groupId !== curMeta.groupId ||
          cur.groupTitle !== curMeta.groupTitle ||
          cur.tabOrder !== curMeta.tabOrder ||
          cur.tabLabel !== curMeta.tabLabel ||
          cur.tabLabelCustom !== curMeta.tabLabelCustom ||
          cur.firstUserPrompt !== curMeta.firstUserPrompt ||
          cur.tabArchived !== curMeta.tabArchived ||
          cur.archived !== curMeta.archived ||
          cur.pinned !== curMeta.pinned ||
          cur.unread !== curMeta.unread ||
          cur.workspaceId !== curMeta.workspaceId ||
          cur.openPaneCount !== curMeta.openPaneCount
        if (!changed) return cur
        return {
          ...cur,
          title: curMeta.title,
          groupId: curMeta.groupId,
          groupTitle: curMeta.groupTitle,
          tabOrder: curMeta.tabOrder,
          tabLabel: curMeta.tabLabel,
          tabLabelCustom: curMeta.tabLabelCustom,
          firstUserPrompt: curMeta.firstUserPrompt,
          tabArchived: curMeta.tabArchived,
          archived: curMeta.archived,
          pinned: curMeta.pinned,
          unread: curMeta.unread,
          workspaceId: curMeta.workspaceId,
          ...(curMeta.openPaneCount !== undefined
            ? { openPaneCount: curMeta.openPaneCount }
            : { openPaneCount: undefined }),
        }
      })
    },
    [loadSession]
  )

  useEffect(() => {
    let routerRefreshTimer: ReturnType<typeof setTimeout> | null = null
    let routerStatusTimer: ReturnType<typeof setTimeout> | null = null
    let pendingStatusPayload: RouterStatusSummary | null = null

    const unsubs = [
      rpc.on<AgentStatusSummary>('agent:status', (st) => {
        if (st) {
          setAgentStatus(st)
          const curDraft = pendingDraftRef.current
          const curSessionId = activeSessionIdRef.current
          const deferred = deferredSyncOnActivateRef.current
          const action = resolveAgentStatusDraftSyncAction({
            active: activePropRef.current,
            activeSessionId: curSessionId,
            draft: curDraft,
            activeRuns: st.activeRuns,
            pendingFinishedRunId: deferred.pendingFinishedRunId,
          })
          if (action === 'load' && curSessionId) {
            void loadSession(curSessionId)
          } else if (action === 'defer' && curSessionId && curDraft) {
            deferred.sessionId = curSessionId
            deferred.pendingFinishedRunId = curDraft.runId
          }
        }
      }),
      rpc.on<{ sessionId: string; items: AgentQueuedPromptItem[] }>(
        'agent:queue-updated',
        (payload) => {
          if (
            payload &&
            payload.sessionId === activeSessionIdRef.current &&
            Array.isArray(payload.items)
          ) {
            setQueuedMessages(payload.items)
          }
        }
      ),
      rpc.on<AgentWorkspace[]>('agent:workspaces-updated', (wsList) => {
        if (Array.isArray(wsList)) setWorkspaces(wsList)
      }),
      rpc.on<AgentSessionsUpdatedEvent>('agent:sessions-updated', (ev) => {
        if (!activePropRef.current) {
          const deferred = deferredSyncOnActivateRef.current
          deferred.sessions = true
          if (ev) {
            const curId = activeSessionIdRef.current
            const isTabArchiveForActive = ev.reason === 'tab-archived' && ev.sessionId === curId
            const prevIsTabArchiveForActive =
              deferred.lastSessionsEvent?.reason === 'tab-archived' &&
              deferred.lastSessionsEvent?.sessionId === curId
            if (isTabArchiveForActive || !prevIsTabArchiveForActive) {
              deferred.lastSessionsEvent = ev
            }
            if (
              ev.sessionId === curId ||
              (ev.groupId && ev.groupId === activeSessionRef.current?.groupId)
            ) {
              deferred.sessionId = curId
            }
          }
          return
        }
        void refreshSessions().then((latest) => {
          reconcileActiveSessionWithMetaList(latest, ev)
        })
      }),
      rpc.on<LlmProviderConfig | null>('llm:provider-changed', (p) => {
        if (p) {
          setActiveProviderId(p.id)
          setActiveProviderModel(p.model)
        } else {
          setActiveProviderId('')
          setActiveProviderModel('')
        }
      }),
      rpc.on<AgentConfig>('agent:config-changed', (cfg) => {
        if (cfg) setAgentConfig(cfg)
      }),
      rpc.on('config:patch-changed', () => {
        void refreshMeta()
      }),
      rpc.on('router:updated', () => {
        if (routerRefreshTimer) clearTimeout(routerRefreshTimer)
        routerRefreshTimer = setTimeout(() => {
          routerRefreshTimer = null
          void refreshRouters()
        }, 300)
        if (
          activeSessionRef.current?.sessionKind === 'router' &&
          activeSessionRef.current.id &&
          !userChangedTargetForSessionRef.current
        ) {
          void loadSession(activeSessionRef.current.id)
        }
      }),
      rpc.on<RouterStatusSummary>('router:status', (st) => {
        if (!st || !Array.isArray(st.routers)) return
        pendingStatusPayload = st
        if (routerStatusTimer) return
        routerStatusTimer = setTimeout(() => {
          routerStatusTimer = null
          if (pendingStatusPayload) {
            setRouterStatus(pendingStatusPayload)
            pendingStatusPayload = null
          }
        }, 300)
      }),
      rpc.on('agent:tools-updated', () => {
        setToolsRefreshTick((t) => t + 1)
      }),
      rpc.on<RouterEvent>('router:event', (ev) => {
        if (ev?.type === 'user-notify' && ev.message && !ev.handledByNotificationCenter) {
          showNotice(ev.message)
        }
      }),
      rpc.on<AgentMemoryEntry[]>('agent:memories-updated', (list) => {
        if (Array.isArray(list)) setMemories(list)
      }),
      rpc.on<SessionUsageSummary>('agent:usage-updated', (summary) => {
        if (summary && summary.sessionId === activeSessionIdRef.current) {
          setSessionUsage(summary)
        }
      }),
      rpc.on<RemainingQuotasSnapshot>('agent:quotas-updated', (snap) => {
        if (snap) setRemainingQuotas(snap)
      }),
      rpc.on<{ runtimeId?: string; commands?: AgentSlashCommand[] }>(
        'agent:commands-updated',
        (ev) => {
          if (!ev?.commands) return
          const activeRuntime =
            composerTargetRef.current.providerKind === 'acp'
              ? composerTargetRef.current.providerId
              : 'builtin'
          if (!ev.runtimeId || ev.runtimeId === activeRuntime) {
            setProviderCommands(ev.commands)
          }
        }
      ),
      rpc.on<{
        providerKind: 'llm' | 'acp'
        providerId: string
        data: ProviderModelsResponse
      }>('agent:provider-discovery-updated', (ev) => {
        if (!ev || !ev.providerId || !ev.data) return
        const key = `${ev.providerKind}:${ev.providerId}`
        setProviderDiscoveryByKey((prev) => ({
          ...prev,
          [key]: ev.data,
        }))
      }),
      rpc.on<AgentSessionActionsState>('agent:session-actions-updated', (st) => {
        if (st && st.sessionId === activeSessionIdRef.current) {
          setSessionActionsState((prev) => stabilizeSessionActionsState(prev, st))
        }
      }),
      rpc.on<AgentEvent>('agent:event', (ev) => {
        if (!ev) return
        if (ev.type === 'mode-updated') {
          if (ev.modes && ev.modes.length > 0) {
            const key = `acp:${ev.runtimeId}`
            setProviderDiscoveryByKey((prev) => ({
              ...prev,
              [key]: {
                ...(prev[key] ?? { models: [], source: 'acp' as const }),
                modes: ev.modes,
                currentMode: ev.currentMode,
              },
            }))
          }
          if (ev.sessionId === activeSessionIdRef.current) {
            setAcpModeId(ev.currentMode)
            setActiveSession((cur) =>
              cur && cur.id === ev.sessionId ? { ...cur, modeId: ev.currentMode } : cur
            )
          }
          return
        }
        if (ev.type === 'approval-required') {
          setPendingApprovals((prev) =>
            prev.some((a) => a.approvalId === ev.approval.approvalId) ? prev : [...prev, ev.approval]
          )
        } else if (ev.type === 'approval-resolved') {
          setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId))
        } else if (ev.type === 'question-required') {
          setPendingQuestions((prev) =>
            prev.some((q) => q.questionId === ev.question.questionId) ? prev : [...prev, ev.question]
          )
          setQuestionDrafts((prev) => {
            if (prev[ev.question.questionId]) return prev
            return { ...prev, [ev.question.questionId]: buildDefaultQuestionValues(ev.question) }
          })
        } else if (ev.type === 'question-resolved') {
          setPendingQuestions((prev) => prev.filter((q) => q.questionId !== ev.questionId))
          setQuestionDrafts((prev) => {
            if (!(ev.questionId in prev)) return prev
            const next = { ...prev }
            delete next[ev.questionId]
            return next
          })
        } else if (ev.type === 'commands-updated') {
          setProviderCommands(ev.commands)
        }

        if (ev.sessionId !== activeSessionIdRef.current) {
          if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
            if (!activePropRef.current) {
              deferredSyncOnActivateRef.current.sessions = true
            } else {
              void refreshSessions()
            }
          }
          return
        }

        switch (ev.type) {
          case 'run-start': {
            runStartSeqRef.current += 1
            deferredSyncOnActivateRef.current.pendingFinishedRunId = null
            const nextRunDraft: StreamingDraft = {
              runId: ev.runId,
              sessionId: ev.sessionId,
              runtimeId: ev.runtimeId,
              startedAt: ev.ts,
              blocks: [],
            }
            if (!activePropRef.current) {
              if (draftRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(draftRafRef.current)
                draftRafRef.current = null
              }
              pendingDraftRef.current = nextRunDraft
              draftRef.current = nextRunDraft
              pendingUserMessageRef.current = null
              deferredSyncOnActivateRef.current.sessionId = ev.sessionId
              break
            }
            setErrorBanner(null)
            const startedUserMsg = ev.userMessage
            if (startedUserMsg) {
              pendingUserMessageRef.current = null
              setPendingUserMessage(null)
              setActiveSession((cur) => {
                if (!cur || cur.id !== ev.sessionId) return cur
                if (cur.messages.some((m) => m.id === startedUserMsg.id)) return cur
                const next: AgentSessionDetail = {
                  ...cur,
                  updatedAt: Math.max(cur.updatedAt, startedUserMsg.createdAt),
                  messages: [...cur.messages, startedUserMsg],
                }
                activeSessionRef.current = next
                return next
              })
            }
            flushDraftImmediate(nextRunDraft)
            void loadSession(ev.sessionId)
            break
          }
          case 'text-delta':
          case 'reasoning-delta':
          case 'tool-progress': {
            const cur = pendingDraftRef.current
            let nextDraft: StreamingDraft | null = cur
            if (cur && cur.runId === ev.runId) {
              nextDraft = { ...cur, blocks: applyAgentEventToBlocks(cur.blocks, ev) }
            } else if (ev.type === 'text-delta' || ev.type === 'reasoning-delta') {
              nextDraft = {
                runId: ev.runId,
                sessionId: ev.sessionId,
                runtimeId:
                  composerTargetRef.current.providerKind === 'acp'
                    ? composerTargetRef.current.providerId
                    : 'builtin',
                startedAt: ev.ts,
                blocks: applyAgentEventToBlocks([], ev),
              }
            }
            if (nextDraft !== cur) {
              scheduleStreamingDraftCommit(nextDraft)
            }
            break
          }
          case 'tool-call':
          case 'tool-result': {
            const cur = pendingDraftRef.current
            let nextDraft: StreamingDraft | null = cur
            if (cur && cur.runId === ev.runId) {
              nextDraft = { ...cur, blocks: applyAgentEventToBlocks(cur.blocks, ev) }
            } else if (ev.type === 'tool-call') {
              nextDraft = {
                runId: ev.runId,
                sessionId: ev.sessionId,
                runtimeId:
                  composerTargetRef.current.providerKind === 'acp'
                    ? composerTargetRef.current.providerId
                    : 'builtin',
                startedAt: ev.ts,
                blocks: applyAgentEventToBlocks([], ev),
              }
            }
            if (!activePropRef.current) {
              pendingDraftRef.current = nextDraft
              draftRef.current = nextDraft
              break
            }
            flushDraftImmediate(nextDraft)
            break
          }
          case 'run-done': {
            if (!activePropRef.current) {
              if (draftRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(draftRafRef.current)
                draftRafRef.current = null
              }
              deferredSyncOnActivateRef.current.sessions = true
              deferredSyncOnActivateRef.current.sessionId = ev.sessionId
              deferredSyncOnActivateRef.current.actionsSessionId = ev.sessionId
              deferredSyncOnActivateRef.current.pendingFinishedRunId = ev.runId
              break
            }
            deferredSyncOnActivateRef.current.pendingFinishedRunId = ev.runId
            const expectedSeq = loadSessionSeqRef.current + 1
            void loadSession(ev.sessionId).finally(() => {
              if (
                activePropRef.current &&
                deferredSyncOnActivateRef.current.pendingFinishedRunId === ev.runId
              ) {
                deferredSyncOnActivateRef.current.pendingFinishedRunId = null
              }
              if (
                loadSessionSeqRef.current === expectedSeq &&
                pendingDraftRef.current &&
                pendingDraftRef.current.runId === ev.runId
              ) {
                flushDraftImmediate(null)
              }
            })
            void refreshSessions()
            if (ev.runtimeId !== 'builtin') {
              void refreshSessionActionsState(ev.sessionId)
            }
            break
          }
          case 'run-error':
            if (!activePropRef.current) {
              if (draftRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(draftRafRef.current)
                draftRafRef.current = null
              }
              setPendingUserMessage(null)
              setErrorBanner({ message: ev.error, fallbackRuntimeId: ev.fallbackRuntimeId })
              deferredSyncOnActivateRef.current.sessions = true
              deferredSyncOnActivateRef.current.sessionId = ev.sessionId
              deferredSyncOnActivateRef.current.actionsSessionId = ev.sessionId
              deferredSyncOnActivateRef.current.pendingFinishedRunId = ev.runId
              break
            }
            if (!pendingDraftRef.current || pendingDraftRef.current.runId === ev.runId) {
              flushDraftImmediate(null)
            }
            setPendingUserMessage(null)
            setErrorBanner({ message: ev.error, fallbackRuntimeId: ev.fallbackRuntimeId })
            deferredSyncOnActivateRef.current.pendingFinishedRunId = ev.runId
            void loadSession(ev.sessionId).finally(() => {
              if (
                activePropRef.current &&
                deferredSyncOnActivateRef.current.pendingFinishedRunId === ev.runId
              ) {
                deferredSyncOnActivateRef.current.pendingFinishedRunId = null
              }
            })
            void refreshSessions()
            if (ev.runtimeId !== 'builtin') {
              void refreshSessionActionsState(ev.sessionId)
            }
            break
          case 'run-cancelled':
            if (pendingDraftRef.current && pendingDraftRef.current.runId !== ev.runId) {
              break
            }
            if (!activePropRef.current) {
              if (draftRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(draftRafRef.current)
                draftRafRef.current = null
              }
              deferredSyncOnActivateRef.current.sessions = true
              deferredSyncOnActivateRef.current.sessionId = ev.sessionId
              deferredSyncOnActivateRef.current.actionsSessionId = ev.sessionId
              deferredSyncOnActivateRef.current.pendingFinishedRunId = ev.runId
              break
            }
            flushDraftImmediate(null)
            deferredSyncOnActivateRef.current.pendingFinishedRunId = ev.runId
            void loadSession(ev.sessionId).finally(() => {
              if (
                activePropRef.current &&
                deferredSyncOnActivateRef.current.pendingFinishedRunId === ev.runId
              ) {
                deferredSyncOnActivateRef.current.pendingFinishedRunId = null
              }
            })
            void refreshSessions()
            if (ev.runtimeId !== 'builtin') {
              void refreshSessionActionsState(ev.sessionId)
            }
            break
          default:
            break
        }
      }),
    ]
    return () => {
      if (routerRefreshTimer) clearTimeout(routerRefreshTimer)
      if (routerStatusTimer) clearTimeout(routerStatusTimer)
      for (const u of unsubs) u()
    }
  }, [
    rpc,
    loadSession,
    refreshSessions,
    refreshRouters,
    refreshMeta,
    refreshSessionActionsState,
    reconcileActiveSessionWithMetaList,
  ])

  useEffect(() => {
    if (!active) return
    const deferred = deferredSyncOnActivateRef.current
    if (
      !deferred.sessions &&
      !deferred.sessionId &&
      !deferred.actionsSessionId &&
      !deferred.pendingFinishedRunId
    ) {
      return
    }
    const needSessions = deferred.sessions
    const lastEv = deferred.lastSessionsEvent
    const needSessionId = deferred.sessionId
    const needActionsId = deferred.actionsSessionId
    const pendingFinishedRunId = deferred.pendingFinishedRunId
    deferred.sessions = false
    deferred.lastSessionsEvent = null
    deferred.sessionId = null
    deferred.actionsSessionId = null
    deferred.pendingFinishedRunId = null
    if (needSessions) {
      void refreshSessions().then((latest) => {
        reconcileActiveSessionWithMetaList(latest, lastEv)
      })
    }
    if (needSessionId && needSessionId === activeSessionIdRef.current) {
      void loadSession(needSessionId).finally(() => {
        if (pendingFinishedRunId && pendingDraftRef.current?.runId === pendingFinishedRunId) {
          flushDraftImmediate(null)
        }
      })
    } else if (pendingFinishedRunId && pendingDraftRef.current?.runId === pendingFinishedRunId) {
      flushDraftImmediate(null)
    }
    if (needActionsId && needActionsId === activeSessionIdRef.current) {
      void refreshSessionActionsState(needActionsId)
    }
  }, [
    active,
    refreshSessions,
    loadSession,
    refreshSessionActionsState,
    reconcileActiveSessionWithMetaList,
    flushDraftImmediate,
  ])

  useEffect(() => {
    if (!activeSessionId) {
      setSessionUsage(null)
      setSessionActionsState(null)
      return
    }
    let cancelled = false
    void rpc
      .invoke<SessionUsageSummary | null>('agent.getSessionUsage', activeSessionId)
      .then((u) => {
        if (!cancelled) setSessionUsage(u ?? null)
      })
      .catch(() => {
        if (!cancelled) setSessionUsage(null)
      })
    void refreshSessionActionsState(activeSessionId)
    return () => {
      cancelled = true
    }
  }, [rpc, activeSessionId, refreshSessionActionsState])

  useEffect(() => {
    const rtId = composerTarget.providerKind === 'acp' ? composerTarget.providerId : 'builtin'
    let cancelled = false
    void rpc
      .invoke<AgentSlashCommand[]>('agent.listSlashCommands', rtId, activeSessionId ?? undefined)
      .then((cmds) => {
        if (!cancelled) setProviderCommands(Array.isArray(cmds) ? cmds : [])
      })
      .catch(() => {
        if (!cancelled) setProviderCommands([])
      })
    return () => {
      cancelled = true
    }
  }, [rpc, composerTarget.providerKind, composerTarget.providerId, activeSessionId])

  const sendPrompt = useCallback(
    async (
      text: string,
      opts?: {
        forceNewSession?: boolean
        runtimeId?: string
        queueMode?: 'queue'
        attachments?: ComposerPendingImage[]
      }
    ) => {
      const clean = text.trim()
      const attachedImages =
        opts?.attachments !== undefined ? [...opts.attachments] : [...pendingImagesRef.current]
      const hasImages = attachedImages.length > 0
      if (!clean && !hasImages) return
      setErrorBanner(null)
      setSlashDismissed(false)
      setFileMentionDismissed(false)

      const clientCmd = !hasImages ? resolveDirectClientSlashCommand(clean) : null
      if (clientCmd) {
        setDraftInput('')
        setCursorPos(0)
        const name = clientCmd.command.name
        if (name === 'new' || name === 'clear') {
          const cmdName = name === 'clear' || clientCmd.rawName === 'clear' ? 'clear' : 'new'
          const cmdSlash = `/${cmdName}`
          const resetAction = resolveClientSlashResetAction({
            command: cmdName,
            activeSession: activeSessionRef.current,
            isSearchRole: isSearchRoleSession(),
            configuredSearchRouterId: agentConfigRef.current?.agents?.searchAgent?.routerId,
            defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
          })
          if (resetAction.kind === 'router-command') {
            const res = await rpc
              .invoke<RouterExecuteCommandResult>('router.executeCommand', {
                routerId: resetAction.routerId,
                command: resetAction.command,
                ...(clientCmd.arg ? { arg: clientCmd.arg } : {}),
                source: 'slash-command',
                ...(resetAction.previousSessionId
                  ? { previousSessionId: resetAction.previousSessionId }
                  : {}),
              })
              .catch(() => null)
            if (!res) {
              showNotice(
                l(
                  '开启路由新会话失败：目标路由不存在或未启用',
                  'Failed to start new router session: target router not found or disabled'
                )
              )
              return
            }
            if (res.blocked || res.dropped) {
              showNotice(res.message || l('指令已被路由 Hook 拦截', 'Command blocked by router hook'))
              return
            }
            const created = res.session
            if (!created) {
              showNotice(res.message || l('开启路由新会话失败', 'Failed to start new router session'))
              return
            }
            loadSessionSeqRef.current += 1
            userChangedTargetForSessionRef.current = false
            draftTextBySessionRef.current.delete(activeSessionIdRef.current ?? DRAFT_NEW_KEY)
            flushDraftImmediate(null)
            setPendingUserMessage(null)
            setQueuedMessages([])
            activeSessionIdRef.current = created.id
            activeSessionRef.current = created
            setActiveSessionId(created.id)
            setActiveSession(created)
            void loadSession(created.id)
            await Promise.all([refreshSessions(), refreshRouters()])
            showNotice(
              l(
                '已归档原对话，并为路由「{title}」重新开始',
                'Archived previous conversation and restarted router "{title}"',
                { title: created.title }
              )
            )
            return
          }

          if (resetAction.kind === 'no-active-session') {
            showNotice(
              l('请先打开一个会话再执行 {cmd}', 'Open a session before running {cmd}', {
                cmd: cmdSlash,
              })
            )
            return
          }
          if (resetAction.kind === 'archived-session') {
            showNotice(
              resetAction.scope === 'session'
                ? l(
                    '该会话已归档，请先恢复后再执行 {cmd}',
                    'This session is archived; restore it before running {cmd}',
                    { cmd: cmdSlash }
                  )
                : l(
                    '该 Agent 页签已归档，请先恢复后再执行 {cmd}',
                    'This agent tab is archived; restore it before running {cmd}',
                    { cmd: cmdSlash }
                  )
            )
            return
          }

          userOverrodeSearchRoleRef.current = true
          const res = await rpc
            .invoke<ReplaceAgentTabResult>('agent.replaceAgentTab', resetAction.sessionId)
            .catch(() => null)
          if (!res || !res.ok || !res.session) {
            if (res?.errorCode === 'AGENT_TAB_BUSY') {
              showNotice(
                l(
                  '当前页签正在运行中，请先停止后再执行 {cmd}',
                  'Active tab is busy; stop it before running {cmd}',
                  { cmd: cmdSlash }
                )
              )
            } else if (res?.errorCode === 'AGENT_TAB_ARCHIVED') {
              showNotice(
                res.error ||
                  l(
                    '当前对话已归档，请先恢复后再执行 {cmd}',
                    'Current conversation is archived; restore it before running {cmd}',
                    { cmd: cmdSlash }
                  )
              )
            } else {
              showNotice(
                res?.error ||
                  l('清理并归档当前对话失败', 'Failed to clear and archive current conversation')
              )
            }
            return
          }
          loadSessionSeqRef.current += 1
          userChangedTargetForSessionRef.current = false
          draftTextBySessionRef.current.delete(resetAction.sessionId)
          draftImagesBySessionRef.current.delete(resetAction.sessionId)
          flushDraftImmediate(null)
          setPendingUserMessage(null)
          setQueuedMessages([])
          setErrorBanner(null)
          if (res.groupId) {
            activeTabByGroupRef.current.set(res.groupId, res.session.id)
          }
          activeSessionIdRef.current = res.session.id
          activeSessionRef.current = res.session
          setActiveSessionId(res.session.id)
          setActiveSession(res.session)
          await refreshSessions()
          showNotice(
            l(
              '已清理并归档原对话，在当前页签重新开始（兄弟页签不受影响）',
              'Archived previous conversation and restarted in current tab (sibling tabs untouched)'
            )
          )
          return
        }
        if (name === 'compact') {
          if (!activeSessionIdRef.current) {
            showNotice(l('请先打开一个会话再压缩上下文', 'Open a session before compacting context'))
            return
          }
          if (
            activeSessionRef.current?.sessionKind === 'router' &&
            activeSessionRef.current.routerId
          ) {
            const res = await rpc
              .invoke<RouterExecuteCommandResult>('router.executeCommand', {
                routerId: activeSessionRef.current.routerId,
                command: 'compact',
                ...(clientCmd.arg ? { arg: clientCmd.arg } : {}),
                source: 'slash-command',
                previousSessionId: activeSessionRef.current.id,
              })
              .catch(() => null)
            if (!res) {
              showNotice(l('压缩上下文失败', 'Failed to compact context'))
              return
            }
            if (res.blocked || res.dropped) {
              showNotice(res.message || l('指令已被路由 Hook 拦截', 'Command blocked by router hook'))
              return
            }
            showNotice(
              res.message ||
                (res.ok
                  ? l('已压缩 {count} 条消息', 'Compacted {count} messages', {
                      count: res.summarizedCount ?? 0,
                    })
                  : l('无需压缩', 'Nothing to compact'))
            )
            if (res.ok && activeSessionIdRef.current) {
              void loadSession(activeSessionIdRef.current)
            }
            return
          }
          const res = await rpc
            .invoke<{ ok: boolean; summarizedCount: number; message?: string }>(
              'agent.compactSession',
              activeSessionIdRef.current
            )
            .catch(() => null)
          showNotice(
            res?.message ||
              (res?.ok
                ? l('已压缩 {count} 条消息', 'Compacted {count} messages', {
                    count: res.summarizedCount,
                  })
                : l('无需压缩', 'Nothing to compact'))
          )
          if (res?.ok && activeSessionIdRef.current) {
            void loadSession(activeSessionIdRef.current)
          }
          return
        }
        if (name === 'memory') {
          setMemoryModalError(null)
          setMemoryModalOpen((open) => !open)
          showNotice(l('已切换长期记忆弹窗', 'Toggled long-term memory dialog'))
          return
        }
        if (name === 'tools') {
          openAgentSettings('policy')
          return
        }
        if (name === 'usage') {
          openAgentSettings('usage')
          return
        }
        if (name === 'settings') {
          openAgentSettings()
          return
        }
        if (name === 'policy') {
          const arg = clientCmd.arg.trim()
          const target = composerTargetRef.current
          if (target.providerKind === 'acp') {
            const modes = (
              providerDiscoveryByKeyRef.current[`acp:${target.providerId}`]?.modes ?? []
            ).map((m) => localizeModeOptionWith(m, target.providerId, l))
            if (modes.length === 0) {
              showNotice(
                l(
                  '当前 ACP 智能体未上报可切换模式',
                  'The active ACP agent has not reported switchable modes'
                )
              )
              return
            }
            const lowerArg = arg.toLowerCase()
            const matched = modes.find(
              (m) =>
                m.id.toLowerCase() === lowerArg || m.label.toLowerCase() === lowerArg
            )
            if (matched) {
              await applyAcpModeSelectionRef.current(matched.id, { announce: true })
            } else {
              showNotice(
                l('用法：/policy <{modes}>', 'Usage: /policy <{modes}>', {
                  modes: modes.map((m) => m.id).join('|'),
                })
              )
            }
            return
          }
          const lowerArg = arg.toLowerCase()
          if (lowerArg === 'strict' || lowerArg === 'balanced' || lowerArg === 'trusted') {
            const cfg = await rpc
              .invoke<AgentConfig>('agent.updateConfig', { approvalPolicy: lowerArg })
              .catch(() => null)
            if (cfg) setAgentConfig(cfg)
            const label = policyOptions.find((p) => p.id === lowerArg)?.label ?? lowerArg
            showNotice(
              l('已切换工具审批策略为：{label}', 'Tool approval policy set to: {label}', { label })
            )
          } else {
            showNotice(
              l('用法：/policy <strict|balanced|trusted>', 'Usage: /policy <strict|balanced|trusted>')
            )
          }
          return
        }
        if (name === 'help') {
          showNotice(
            l('可用指令：{cmds}', 'Available commands: {cmds}', {
              cmds: CLIENT_SLASH_COMMANDS.map((c) => `/${c.name}`).join('  '),
            })
          )
          return
        }
      }

      if (activeSessionRef.current?.archived) {
        showNotice(
          l('该会话已归档，请先恢复后再发送消息', 'This session is archived. Restore it before sending messages')
        )
        return
      }
      if (activeSessionRef.current?.tabArchived) {
        showNotice(
          l('该 Agent 页签已归档，请先恢复后再发送消息', 'This agent tab is archived. Restore it before sending messages')
        )
        return
      }

      const prevSessionKey = activeSessionIdRef.current ?? DRAFT_NEW_KEY
      setDraftInput('')
      setCursorPos(0)
      draftTextBySessionRef.current.delete(prevSessionKey)
      if (opts?.attachments === undefined && attachedImages.length > 0) {
        pendingImagesRef.current = []
        setPendingImages([])
        draftImagesBySessionRef.current.delete(prevSessionKey)
      }

      const useSearchRole = isSearchRoleSession() && !opts?.runtimeId
      const target = composerTargetRef.current
      const sessionRuntimeId =
        opts?.runtimeId ?? (target.providerKind === 'acp' ? target.providerId : 'builtin')
      const configuredSearchRouterId = agentConfigRef.current?.agents?.searchAgent?.routerId
      const searchUsesRouter = useSearchRole && configuredSearchRouterId !== ''
      let targetSessionId = opts?.forceNewSession ? undefined : activeSessionIdRef.current ?? undefined
      if (searchUsesRouter) {
        targetSessionId =
          !opts?.forceNewSession && activeSessionRef.current?.sessionKind === 'router'
            ? activeSessionRef.current.id
            : undefined
      } else if (!targetSessionId) {
        const createModeId =
          target.providerKind === 'acp'
            ? (acpModeIdRef.current ||
              agentConfigRef.current?.defaultModeByRuntime?.[target.providerId] ||
              undefined)
            : undefined
        const createEffort =
          reasoningEffortRef.current && reasoningEffortRef.current !== 'default'
            ? reasoningEffortRef.current
            : undefined
        const defaultWsId = !useSearchRole
          ? workspacesRef.current.find((w) => isDefaultWorkspace(w))?.id
          : undefined
        const created = await rpc
          .invoke<AgentSessionDetail>('agent.createSession', {
            runtimeId: useSearchRole ? 'builtin' : sessionRuntimeId,
            ...(defaultWsId ? { workspaceId: defaultWsId } : {}),
            ...(!useSearchRole
              ? {
                  providerKind: target.providerKind,
                  providerId:
                    target.providerKind === 'acp'
                      ? target.providerId
                      : target.providerId || undefined,
                  ...(target.modelId ? { modelId: target.modelId } : {}),
                  ...(createEffort ? { reasoningEffort: createEffort } : {}),
                  ...(createModeId ? { modeId: createModeId } : {}),
                }
              : {}),
          })
          .catch(() => null)
        if (created) {
          userChangedTargetForSessionRef.current = false
          targetSessionId = created.id
          activeSessionIdRef.current = created.id
          setActiveSessionId(created.id)
          setActiveSession(created)
          setQueuedMessages([])
        }
      }

      const currentlyBusy =
        Boolean(pendingUserMessageRef.current) ||
        (Boolean(targetSessionId) &&
          (agentStatusRef.current.activeRuns.some((r) => r.sessionId === targetSessionId) ||
            draftRef.current?.sessionId === targetSessionId))
      const shouldQueue =
        opts?.queueMode === 'queue' || (currentlyBusy && !opts?.forceNewSession)

      if (!shouldQueue) {
        const pendingMsg: PendingUserMessage = {
          id: `pending-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
          content: clean,
          ...(attachedImages.length > 0
            ? {
                attachments: attachedImages.map((img) => ({
                  id: img.id,
                  name: img.name,
                  dataUrl: img.dataUrl,
                  width: img.width,
                  height: img.height,
                })),
              }
            : {}),
          createdAt: Date.now(),
        }
        pendingUserMessageRef.current = pendingMsg
        setPendingUserMessage(pendingMsg)
      }

      const payload: Record<string, unknown> = {
        sessionId: targetSessionId,
        prompt: clean,
        activeDisplayId,
      }
      if (attachedImages.length > 0) {
        payload.attachments = pendingImagesToInputs(attachedImages)
      }
      if (shouldQueue) {
        payload.busyPolicy = 'queue'
      }
      const activeEffOpts = activeReasoningOptionsRef.current
      const chosenEffort = reasoningEffortRef.current
      if (
        activeEffOpts.length > 0 &&
        chosenEffort !== undefined &&
        activeEffOpts.some((o) => o.id === chosenEffort)
      ) {
        payload.reasoningEffort = chosenEffort
      }
      const isExistingRouterSession =
        Boolean(targetSessionId) && activeSessionRef.current?.sessionKind === 'router'
      const useExplicitRouterTarget =
        isExistingRouterSession &&
        shouldSendExplicitComposerTargetForSession({
          session: activeSessionRef.current,
          userChangedTarget: userChangedTargetForSessionRef.current,
        })
      if (opts?.runtimeId) {
        payload.runtimeId = opts.runtimeId
      } else if (useExplicitRouterTarget) {
        if (target.providerKind === 'acp') {
          payload.runtimeId = target.providerId
          payload.model = target.modelId || 'default'
          if (acpModeIdRef.current) payload.modeId = acpModeIdRef.current
        } else {
          payload.runtimeId = 'builtin'
          payload.providerId = target.providerId
          if (target.modelId) payload.model = target.modelId
        }
      } else if (useSearchRole) {
        payload.role = 'search'
      } else if (isExistingRouterSession) {
        if (target.providerKind === 'acp' && acpModeIdRef.current) {
          payload.modeId = acpModeIdRef.current
        }
      } else if (target.providerKind === 'acp') {
        payload.runtimeId = target.providerId
        if (target.modelId) payload.model = target.modelId
        if (acpModeIdRef.current) payload.modeId = acpModeIdRef.current
      } else {
        payload.runtimeId = 'builtin'
        payload.providerId = target.providerId
        if (target.modelId) payload.model = target.modelId
      }

      const changeSeqAtSend = composerTargetChangeSeqRef.current
      try {
        const res = await rpc.invoke<{
          sessionId: string
          runId: string
          runtimeId: string
          queued?: boolean
        }>('agent.sendMessage', payload)
        if (composerTargetChangeSeqRef.current === changeSeqAtSend) {
          userChangedTargetForSessionRef.current = false
        }
        if (res?.queued && !shouldQueue) {
          pendingUserMessageRef.current = null
          setPendingUserMessage(null)
        }
        if (res?.sessionId) {
          for (const img of attachedImages) {
            attachmentUrlCacheRef.current.set(`${res.sessionId}:${img.id}`, img.dataUrl)
          }
          activeSessionIdRef.current = res.sessionId
          setActiveSessionId(res.sessionId)
          void loadSession(res.sessionId)
          void refreshSessions()
        }
      } catch (err) {
        if (!shouldQueue) {
          pendingUserMessageRef.current = null
          setPendingUserMessage(null)
        }
        setDraftInput((cur) => {
          if (cur.trim().length > 0) return cur
          return clean
        })
        if (opts?.attachments === undefined && attachedImages.length > 0) {
          setPendingImages((cur) => {
            if (cur.length > 0) return cur
            pendingImagesRef.current = attachedImages
            return attachedImages
          })
        }
        setErrorBanner({ message: err instanceof Error ? err.message : String(err) })
      }
    },
    [rpc, activeDisplayId, isSearchRoleSession, loadSession, refreshSessions, refreshRouters, openAgentSettings, showNotice, l, policyOptions]
  )

  useEffect(() => {
    if (!initialContext) return
    const key = JSON.stringify(initialContext)
    if (autoSentContextKeyRef.current === key) return
    autoSentContextKeyRef.current = key
    userOverrodeSearchRoleRef.current = false

    if (initialContext.initialTab === 'settings') {
      openAgentSettings(initialContext.initialSettingsTab)
      return
    }
    if (initialContext.initialTab === 'memory') {
      openMemoryModal()
      return
    }
    if (initialContext.focusSessionId) {
      setSelectedArchivedSubrouterId(null)
      activeSessionIdRef.current = initialContext.focusSessionId
      setActiveSessionId(initialContext.focusSessionId)
      void loadSession(initialContext.focusSessionId)
      void refreshSessions()
      return
    }

    if (initialContext.action === 'repair' && initialContext.targetPluginId) {
      const repairPrompt = l(
        '请使用 widget.repair 修复挂件 {id} 的故障：{err}',
        'Use widget.repair to fix widget {id}: {err}',
        {
          id: initialContext.targetPluginId,
          err: initialContext.errorMessage ?? l('插件异常或熔断', 'Plugin error or circuit-broken'),
        }
      )
      void sendPrompt(repairPrompt, { forceNewSession: false })
      return
    }
    if (initialContext.action === 'modify' && initialContext.targetPluginId) {
      setDraftInput(
        l('请使用 widget.modify 修改挂件 {id}：', 'Use widget.modify to modify widget {id}: ', {
          id: initialContext.targetPluginId,
        })
      )
      requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    if (initialContext.initialPrompt) {
      if (initialContext.autoSend) {
        void sendPrompt(initialContext.initialPrompt)
      } else {
        setDraftInput(initialContext.initialPrompt)
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
    }
  }, [initialContext, sendPrompt, openAgentSettings, loadSession, refreshSessions, l])

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    if (el.value.length === 0) {
      el.style.height = `${COMPOSER_MIN_HEIGHT_PX}px`
      el.style.overflowY = 'hidden'
      return
    }
    if (el.clientWidth === 0) return
    el.style.height = 'auto'
    const nextHeight = Math.min(
      COMPOSER_MAX_HEIGHT_PX,
      Math.max(COMPOSER_MIN_HEIGHT_PX, el.scrollHeight)
    )
    el.style.height = `${nextHeight}px`
    el.style.overflowY = el.scrollHeight > COMPOSER_MAX_HEIGHT_PX ? 'auto' : 'hidden'
  }, [])

  useLayoutEffect(() => {
    syncTextareaHeight()
  }, [input, syncTextareaHeight])

  useEffect(() => {
    const el = textareaRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (el.value.length > 0) syncTextareaHeight()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [syncTextareaHeight])

  useEffect(() => {
    if (!reasoningPopoverOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (reasoningPopoverRef.current && !reasoningPopoverRef.current.contains(e.target as Node)) {
        setReasoningPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [reasoningPopoverOpen])

  useEffect(() => {
    if (!policyPopoverOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (policyPopoverRef.current && !policyPopoverRef.current.contains(e.target as Node)) {
        setPolicyPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [policyPopoverOpen])

  const applyVoiceTranscriptInsert = useCallback(
    (result: ReturnType<typeof insertVoiceTranscriptAtSelection>) => {
      if (!result.applied) return
      const ps = paneStateRef.current
      if (ps.panes.length > 0 && ps.layoutMode === 'segmented' && ps.segmentedTab === 'pane') {
        ps.setSegmentedTab('chat')
      }
      inputRef.current = result.nextText
      setDraftInput(result.nextText)
      setCursorPos(result.nextCursor)
      setSlashDismissed(false)
      setFileMentionDismissed(false)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        try {
          el.setSelectionRange(result.nextCursor, result.nextCursor)
        } catch {
          // 忽略失焦/卸载异常
        }
      })
    },
    [setDraftInput]
  )

  const handleVoiceTranscript = useCallback(
    (text: string) => {
      const snapshot = voiceDraftSnapshotRef.current
      voiceDraftSnapshotRef.current = null
      if (isCurrentSessionReadOnlyRef.current) return
      const result = insertVoiceTranscriptAtSelection({
        currentText: inputRef.current,
        currentSessionKey: activeSessionIdRef.current ?? DRAFT_NEW_KEY,
        currentDraftVersion: draftVersionRef.current,
        snapshot,
        transcript: text,
      })
      applyVoiceTranscriptInsert(result)
    },
    [applyVoiceTranscriptInsert]
  )

  const agentVoice = useVoiceCapture({
    rpc,
    source: 'agent-composer',
    ownerWindowRole: isHome ? 'agent-home' : 'overlay',
    ownerDisplayId: activeDisplayId,
    autoDeliver: false,
    onTranscript: handleVoiceTranscript,
  })
  const agentVoiceRef = useRef(agentVoice)
  agentVoiceRef.current = agentVoice

  useEffect(() => {
    return rpc.on<VoiceTranscriptDeliveredEvent>('voice:transcript-delivered', (ev) => {
      if (!ev || typeof ev.text !== 'string') return
      if (ev.sessionId && lastDeliveredVoiceSessionIdRef.current === ev.sessionId) return
      const action = resolveDeliveredAgentTranscriptAction({
        target: ev.target,
        active: activePropRef.current,
        exiting: exitingRef.current,
        readOnly: isCurrentSessionReadOnlyRef.current,
        documentHidden: typeof document !== 'undefined' ? document.hidden : true,
        documentHasFocus: typeof document !== 'undefined' ? document.hasFocus() : false,
      })
      if (action === 'ignore') return
      if (ev.sessionId) {
        lastDeliveredVoiceSessionIdRef.current = ev.sessionId
      }
      if (action === 'fallback-launcher') {
        const trimmed = ev.text.trim()
        if (trimmed) {
          void rpc
            .invoke('shell.toggleOverlay', 'launcher', {
              initialQuery: trimmed,
              skipAutoListen: true,
              nonce: Date.now(),
            })
            .catch(() => undefined)
        }
        return
      }
      const el = textareaRef.current
      const isTextareaFocused =
        Boolean(el) && typeof document !== 'undefined' && document.activeElement === el
      const snapshot: VoiceComposerDraftSnapshot | null = isTextareaFocused && el
        ? {
            sessionKey: activeSessionIdRef.current ?? DRAFT_NEW_KEY,
            draftVersion: draftVersionRef.current,
            selectionStart: el.selectionStart ?? inputRef.current.length,
            selectionEnd: el.selectionEnd ?? inputRef.current.length,
          }
        : null
      const result = insertVoiceTranscriptAtSelection({
        currentText: inputRef.current,
        currentSessionKey: activeSessionIdRef.current ?? DRAFT_NEW_KEY,
        currentDraftVersion: draftVersionRef.current,
        snapshot,
        transcript: ev.text,
      })
      applyVoiceTranscriptInsert(result)
    })
  }, [rpc, applyVoiceTranscriptInsert])

  useEffect(() => {
    if (!agentVoice.isActive || !active || exiting) return
    const onCaptureEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      e.stopPropagation()
      voiceDraftSnapshotRef.current = null
      agentVoiceRef.current.cancel({ silent: true })
    }
    window.addEventListener('keydown', onCaptureEscape, true)
    return () => window.removeEventListener('keydown', onCaptureEscape, true)
  }, [agentVoice.isActive, active, exiting])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const paneEscAction = resolvePaneEscapeAction({
        hasPanes: paneState.panes.length > 0,
        maximized: paneState.maximized,
        layoutMode: paneState.layoutMode,
        expanded: paneState.expanded,
      })
      const action = resolveAgentPanelEscapeAction({
        voiceActive: agentVoiceRef.current.isActive,
        lightboxImage: Boolean(lightboxImage),
        memoryModalOpen,
        reasoningPopoverOpen,
        policyPopoverOpen,
        slashMenuOpen: slashMenuOpenRef.current,
        fileMentionMenuOpen: fileMentionMenuOpenRef.current,
        paneEscAction,
        modelPickerOpen,
        isHome,
      })
      if (action === 'cancel-voice') {
        e.preventDefault()
        voiceDraftSnapshotRef.current = null
        agentVoiceRef.current.cancel({ silent: true })
        return
      }
      if (action === 'close-lightbox') {
        e.preventDefault()
        setLightboxImage(null)
        return
      }
      if (action === 'close-memory') {
        e.preventDefault()
        closeMemoryModal()
        return
      }
      if (action === 'close-reasoning') {
        e.preventDefault()
        setReasoningPopoverOpen(false)
        return
      }
      if (action === 'close-policy') {
        e.preventDefault()
        setPolicyPopoverOpen(false)
        return
      }
      if (paneLauncherOpen) {
        e.preventDefault()
        setPaneLauncherOpen(false)
        return
      }
      if (action === 'dismiss-slash') {
        e.preventDefault()
        setSlashDismissed(true)
        return
      }
      if (action === 'dismiss-file-mention') {
        e.preventDefault()
        setFileMentionDismissed(true)
        return
      }
      if (action === 'unmaximize-pane') {
        e.preventDefault()
        paneState.setMaximized(false)
        return
      }
      if (action === 'close-pane-drawer') {
        e.preventDefault()
        paneState.setExpanded(false, true)
        return
      }
      if (action === 'defer-model-picker' || action === 'none') return
      e.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    onClose,
    isHome,
    lightboxImage,
    memoryModalOpen,
    reasoningPopoverOpen,
    policyPopoverOpen,
    paneLauncherOpen,
    modelPickerOpen,
    paneState.panes.length,
    paneState.maximized,
    paneState.layoutMode,
    paneState.expanded,
    paneState.setMaximized,
    paneState.setExpanded,
  ])

  const acpRuntimeEntries = useMemo(
    () =>
      Object.entries(agentConfig?.externalRuntimes ?? {})
        .filter(([, cfg]) => isLocalAgentRuntimeConfig(cfg))
        .map(([id, config]) => ({ id, config })),
    [agentConfig?.externalRuntimes]
  )

  const handleComposerTargetChange = useCallback(
    (next: ComposerTarget) => {
      userOverrodeSearchRoleRef.current = true
      userSelectedTargetRef.current = true
      userChangedTargetForSessionRef.current = true
      const nextMode =
        next.providerKind === 'acp'
          ? (agentConfigRef.current?.defaultModeByRuntime?.[next.providerId] ?? '')
          : ''
      if (
        next.providerKind !== composerTargetRef.current.providerKind ||
        next.providerId !== composerTargetRef.current.providerId
      ) {
        acpModeIdRef.current = nextMode
        setAcpModeId(nextMode)
      }
      composerTargetRef.current = next
      setComposerTarget(next)
      const effectiveMode =
        next.providerKind === 'acp'
          ? (acpModeIdRef.current || nextMode || undefined)
          : undefined
      if (persistRouterSessionTarget(next, { modeId: effectiveMode })) {
        return
      }
      composerTargetChangeSeqRef.current += 1
      persistComposerSelection({
        providerKind: next.providerKind,
        providerId: next.providerId,
        modelId: next.modelId,
        reasoningEffort: reasoningEffortRef.current,
        ...(effectiveMode ? { modeId: effectiveMode } : {}),
        ...(activeSessionIdRef.current ? { sessionId: activeSessionIdRef.current } : {}),
        updatedAt: Date.now(),
      })
      if (next.providerKind === 'llm' && next.providerId !== activeProviderIdRef.current) {
        setActiveProviderId(next.providerId)
        const matched = providers.find((p) => p.id === next.providerId)
        if (matched) setActiveProviderModel(matched.model)
        void rpc.invoke('llm.setActiveProvider', next.providerId).then(() => refreshMeta())
      }
    },
    [rpc, providers, refreshMeta, persistComposerSelection, persistRouterSessionTarget]
  )

  const handleModelsLoaded = useCallback(
    (kind: 'llm' | 'acp', id: string, res: ProviderModelsResponse) => {
      const key = `${kind}:${id}`
      setProviderDiscoveryByKey((prev) => ({
        ...prev,
        [key]:
          kind === 'acp'
            ? {
                ...res,
                modes:
                  res.modes && res.modes.length > 0 ? res.modes : prev[key]?.modes,
                currentMode: res.currentMode ?? prev[key]?.currentMode,
              }
            : res,
      }))
    },
    []
  )

  const localizeAcpModeOption = useCallback(
    (opt: ProviderModeOption): ProviderModeOption =>
      localizeModeOptionWith(opt, composerTarget.providerId, l),
    [composerTarget.providerId, l]
  )

  const isAcpComposer = composerTarget.providerKind === 'acp'
  const activeDiscoveryKey = composerTarget.providerId
    ? `${composerTarget.providerKind}:${composerTarget.providerId}`
    : ''
  const activeDiscovery = activeDiscoveryKey
    ? providerDiscoveryByKey[activeDiscoveryKey]
    : undefined
  const activeAcpDiscovery = isAcpComposer ? activeDiscovery : undefined
  const activeAcpModes: ProviderModeOption[] = useMemo(
    () => (activeAcpDiscovery?.modes ?? []).map(localizeAcpModeOption),
    [activeAcpDiscovery?.modes, localizeAcpModeOption]
  )
  const useAcpModes = isAcpComposer && activeAcpModes.length > 0
  const showModeControl = !isAcpComposer || activeAcpModes.length > 0
  const canCycleMode =
    (!isAcpComposer && policyOptions.length > 1) || (useAcpModes && activeAcpModes.length > 1)
  const effectiveAcpModeId = useMemo(() => {
    if (!useAcpModes) return ''
    const hasId = (id?: string) => Boolean(id && activeAcpModes.some((m) => m.id === id))
    if (hasId(acpModeId)) return acpModeId
    if (sessionMatchesAcpRuntime(activeSession, composerTarget.providerId) && hasId(activeSession?.modeId)) {
      return activeSession!.modeId!
    }
    const defaultForRuntime = agentConfig?.defaultModeByRuntime?.[composerTarget.providerId]
    if (hasId(defaultForRuntime)) return defaultForRuntime!
    if (hasId(activeAcpDiscovery?.currentMode)) return activeAcpDiscovery!.currentMode!
    return activeAcpModes[0]?.id ?? ''
  }, [
    useAcpModes,
    activeAcpModes,
    acpModeId,
    activeSession,
    composerTarget.providerId,
    agentConfig?.defaultModeByRuntime,
    activeAcpDiscovery?.currentMode,
  ])
  acpModeIdRef.current =
    effectiveAcpModeId ||
    acpModeId ||
    (isAcpComposer ? (agentConfig?.defaultModeByRuntime?.[composerTarget.providerId] ?? '') : '')

  const providerDiscoveryByKeyRef = useRef(providerDiscoveryByKey)
  providerDiscoveryByKeyRef.current = providerDiscoveryByKey

  const applyAcpModeSelection = useCallback(
    async (modeId: string, opts?: { announce?: boolean }) => {
      const target = composerTargetRef.current
      if (target.providerKind !== 'acp' || !target.providerId) return
      const prevModeId = acpModeIdRef.current
      const modes = (
        providerDiscoveryByKeyRef.current[`acp:${target.providerId}`]?.modes ?? []
      ).map((m) => localizeModeOptionWith(m, target.providerId, l))
      const matched = modes.find((m) => m.id === modeId)
      acpModeIdRef.current = modeId
      setAcpModeId(modeId)
      const matchedSessionId = sessionMatchesAcpRuntime(
        activeSessionRef.current,
        target.providerId
      )
        ? (activeSessionIdRef.current ?? undefined)
        : undefined
      try {
        const res = await rpc.invoke<{
          ok: boolean
          currentMode?: string
          error?: string
        }>('agent.setSessionMode', matchedSessionId, target.providerId, modeId)
        if (res && !res.ok) {
          acpModeIdRef.current = prevModeId
          setAcpModeId(prevModeId)
          if (res.error) showNotice(res.error)
          return
        }
        const finalMode = res?.currentMode ?? modeId
        acpModeIdRef.current = finalMode
        setAcpModeId(finalMode)
        const selectionSessionId = matchedSessionId ?? activeSessionIdRef.current ?? undefined
        setAgentConfig((prev) =>
          prev
            ? {
                ...prev,
                defaultModeByRuntime: {
                  ...(prev.defaultModeByRuntime ?? {}),
                  [target.providerId]: finalMode,
                },
                lastComposerSelection:
                  prev.lastComposerSelection?.providerKind === 'acp' &&
                  prev.lastComposerSelection.providerId === target.providerId
                    ? {
                        ...prev.lastComposerSelection,
                        modeId: finalMode,
                        ...(selectionSessionId ? { sessionId: selectionSessionId } : {}),
                        updatedAt: Date.now(),
                      }
                    : prev.lastComposerSelection,
              }
            : prev
        )
        writeStoredComposerSelection({
          providerKind: target.providerKind,
          providerId: target.providerId,
          modelId: target.modelId,
          reasoningEffort: reasoningEffortRef.current,
          modeId: finalMode,
          ...(selectionSessionId ? { sessionId: selectionSessionId } : {}),
          updatedAt: Date.now(),
        })
        if (opts?.announce) {
          showNotice(
            l('已切换模式为：{label}', 'Switched mode to: {label}', {
              label: matched?.label ?? finalMode,
            })
          )
        }
      } catch (err) {
        acpModeIdRef.current = prevModeId
        setAcpModeId(prevModeId)
        showNotice(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, l, showNotice]
  )
  applyAcpModeSelectionRef.current = applyAcpModeSelection

  const resolvedReasoning = useMemo(
    () => resolveReasoningForModel(activeDiscovery, composerTarget.modelId),
    [activeDiscovery, composerTarget.modelId]
  )
  const activeReasoningOptions: ReasoningOptionItem[] = useMemo(() => {
    if (resolvedReasoning.options.length === 0) return []
    const localized = resolvedReasoning.options.map(localizeReasoningOption)
    if (localized.some((o) => o.id === 'default' || o.id === '')) {
      return localized
    }
    const currentOpt =
      resolvedReasoning.current !== undefined
        ? localized.find((o) => o.id === resolvedReasoning.current)
        : undefined
    return [
      {
        id: 'default',
        label: currentOpt
          ? l('默认（{current}）', 'Default ({current})', { current: currentOpt.label })
          : l('默认', 'Default'),
        desc: l('跟随模型默认思考强度', 'Follow model default reasoning effort'),
      },
      ...localized,
    ]
  }, [resolvedReasoning.options, resolvedReasoning.current, localizeReasoningOption, l])
  const hasReasoningOptions = activeReasoningOptions.length > 0
  const activeReasoningOptionsRef = useRef<ReasoningOptionItem[]>(activeReasoningOptions)
  activeReasoningOptionsRef.current = activeReasoningOptions

  useEffect(() => {
    if (!hasReasoningOptions && reasoningPopoverOpen) {
      setReasoningPopoverOpen(false)
    }
  }, [hasReasoningOptions, reasoningPopoverOpen])

  const activeTargetEnabled = isAcpComposer
    ? Boolean(agentConfig?.externalRuntimes?.[composerTarget.providerId]?.enabled)
    : providers.some((p) => p.id === composerTarget.providerId && p.enabled !== false)

  const handleRefreshActiveDiscovery = useCallback(async () => {
    if (!composerTarget.providerId || refreshingDiscovery) return
    const targetKind = composerTarget.providerKind
    const targetId = composerTarget.providerId
    const targetModel = composerTarget.modelId
    const key = `${targetKind}:${targetId}`
    setRefreshingDiscovery(true)
    try {
      const res = await rpc.invoke<ProviderModelsResponse>(
        'agent.listModelsForProvider',
        targetKind,
        targetId,
        {
          refresh: true,
          ...(targetModel ? { modelId: targetModel } : {}),
        }
      )
      if (res) {
        setProviderDiscoveryByKey((prev) => ({
          ...prev,
          [key]:
            targetKind === 'acp'
              ? {
                  ...res,
                  modes: res.modes && res.modes.length > 0 ? res.modes : prev[key]?.modes,
                  currentMode: res.currentMode ?? prev[key]?.currentMode,
                }
              : res,
        }))
        if (res.error) {
          showNotice(res.error)
        } else {
          showNotice(
            targetKind === 'acp'
              ? l('已刷新模型、模式与思考强度', 'Refreshed models, modes and reasoning')
              : l('已刷新模型与思考强度', 'Refreshed models and reasoning')
          )
        }
      }
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setRefreshingDiscovery(false)
    }
  }, [rpc, composerTarget.providerKind, composerTarget.providerId, composerTarget.modelId, refreshingDiscovery, showNotice, l])

  useEffect(() => {
    if (!composerTarget.providerId || !activeTargetEnabled) return
    const targetKind = composerTarget.providerKind
    const targetId = composerTarget.providerId
    const targetModel = composerTarget.modelId
    const key = `${targetKind}:${targetId}`
    let cancelled = false
    void rpc
      .invoke<ProviderModelsResponse>(
        'agent.listModelsForProvider',
        targetKind,
        targetId,
        targetModel ? { modelId: targetModel } : undefined
      )
      .then((res) => {
        if (cancelled || !res) return
        setProviderDiscoveryByKey((prev) => ({
          ...prev,
          [key]:
            targetKind === 'acp'
              ? {
                  ...res,
                  modes: res.modes && res.modes.length > 0 ? res.modes : prev[key]?.modes,
                  currentMode: res.currentMode ?? prev[key]?.currentMode,
                }
              : res,
        }))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [rpc, composerTarget.providerKind, composerTarget.providerId, composerTarget.modelId, activeTargetEnabled])

  const currentReasoningOption: ReasoningOptionItem | null = useMemo(() => {
    if (activeReasoningOptions.length === 0) return null
    const matched = activeReasoningOptions.find((o) => o.id === reasoningEffort)
    if (matched) return matched
    return (
      activeReasoningOptions.find((o) => o.id === 'default' || o.id === '') ??
      activeReasoningOptions[0]
    )
  }, [activeReasoningOptions, reasoningEffort])

  const activeRouterIdForSkills = useMemo(() => {
    if (activeSession?.sessionKind === 'router' && activeSession.routerId) {
      return activeSession.routerId
    }
    if (!activeSessionId && isSearchRoleSession()) {
      const configured = agentConfig?.agents?.searchAgent?.routerId
      if (configured === '') return null
      return configured?.trim() || DEFAULT_SEARCH_ROUTER_ID
    }
    return null
  }, [
    activeSession?.sessionKind,
    activeSession?.routerId,
    activeSessionId,
    isSearchRoleSession,
    agentConfig?.agents?.searchAgent?.routerId,
  ])

  useEffect(() => {
    if (!activeRouterIdForSkills) {
      setRouterSkillCommands([])
      return
    }
    let cancelled = false
    void rpc
      .invoke<RouterSkillMeta[]>('router.listSkills', activeRouterIdForSkills)
      .then((skills) => {
        if (cancelled) return
        if (!Array.isArray(skills)) {
          setRouterSkillCommands([])
          return
        }
        setRouterSkillCommands(
          skills.map((s) => ({
            name: s.id,
            description: `${s.name}：${s.description}`,
            source: 'provider' as const,
            kind: 'skill' as const,
            execution: 'insert' as const,
          }))
        )
      })
      .catch(() => {
        if (!cancelled) setRouterSkillCommands([])
      })
    return () => {
      cancelled = true
    }
  }, [rpc, activeRouterIdForSkills, routers, agentConfig, toolsRefreshTick])

  const availableSlashCommands = useMemo(
    () =>
      mergeAvailableSlashCommands(
        [...routerSkillCommands, ...providerCommands],
        CLIENT_SLASH_COMMANDS
      ),
    [routerSkillCommands, providerCommands]
  )
  const activeWorkspaceRootPath = activeSession?.workspaceId
    ? workspaces.find((w) => w.id === activeSession.workspaceId)?.rootPath?.trim() ?? ''
    : ''
  const fileSearchCwd =
    activeWorkspaceRootPath ||
    (composerTarget.providerKind === 'acp'
      ? agentConfig?.externalRuntimes?.[composerTarget.providerId]?.cwd?.trim() || ''
      : '')
  const parsedFileMentions = useMemo(() => extractFileMentionTokens(input), [input])
  const activeFileMention = useMemo(
    () => findActiveFileMention(input, cursorPos),
    [input, cursorPos]
  )
  const slashQuery = useMemo(
    () => (activeFileMention ? null : detectSlashCommandQuery(input, cursorPos)),
    [input, cursorPos, activeFileMention]
  )
  const filteredSlashCommands = useMemo(
    () => (slashQuery ? filterSlashCommands(availableSlashCommands, slashQuery.query) : []),
    [slashQuery, availableSlashCommands]
  )
  const activeRouterForSession = useMemo(
    () =>
      activeSession?.sessionKind === 'router' && activeSession.routerId
        ? routersById.get(activeSession.routerId)
        : undefined,
    [activeSession?.sessionKind, activeSession?.routerId, routersById]
  )
  const selectedArchivedSubrouter = useMemo(
    () => (selectedArchivedSubrouterId ? routersById.get(selectedArchivedSubrouterId) : undefined),
    [selectedArchivedSubrouterId, routersById]
  )
  const activeSidebarRouterId =
    selectedArchivedSubrouterId ??
    (activeSession?.sessionKind === 'router' ? (activeSession.routerId ?? null) : null)
  const isEmptyArchivedSubrouterView = Boolean(
    selectedArchivedSubrouterId && !activeSession && selectedArchivedSubrouter?.archived
  )
  const isCurrentSessionReadOnly = Boolean(
    activeSession?.archived ||
      activeSession?.tabArchived ||
      activeRouterForSession?.archived ||
      isEmptyArchivedSubrouterView
  )
  isCurrentSessionReadOnlyRef.current = isCurrentSessionReadOnly

  const currentVoiceSessionKey = activeSessionId ?? DRAFT_NEW_KEY
  const prevVoiceSessionKeyRef = useRef<string>(currentVoiceSessionKey)
  useEffect(() => {
    if (prevVoiceSessionKeyRef.current !== currentVoiceSessionKey) {
      prevVoiceSessionKeyRef.current = currentVoiceSessionKey
      if (agentVoiceRef.current.isActive) {
        voiceDraftSnapshotRef.current = null
        agentVoiceRef.current.cancel({ silent: true })
      }
    }
  }, [currentVoiceSessionKey])

  useEffect(() => {
    if ((exiting || !active || isCurrentSessionReadOnly) && agentVoiceRef.current.isActive) {
      voiceDraftSnapshotRef.current = null
      agentVoiceRef.current.cancel({ silent: true })
    }
  }, [exiting, active, isCurrentSessionReadOnly])

  const handleVoiceButtonClick = useCallback(() => {
    if (isCurrentSessionReadOnlyRef.current) return
    const voice = agentVoiceRef.current
    const action = resolveVoiceButtonClickAction(voice.visualPhase, voice.errorCode)
    if (action === 'voice-settings') {
      openAgentSettings('voice')
      return
    }
    if (action === 'mic-privacy') {
      void rpc
        .invoke('os.openExternal', 'ms-settings:privacy-microphone')
        .catch(() => openAgentSettings('voice'))
      return
    }
    if (!voice.isActive) {
      const el = textareaRef.current
      voiceDraftSnapshotRef.current = {
        sessionKey: activeSessionIdRef.current ?? DRAFT_NEW_KEY,
        draftVersion: draftVersionRef.current,
        selectionStart: el?.selectionStart ?? inputRef.current.length,
        selectionEnd: el?.selectionEnd ?? inputRef.current.length,
      }
    }
    voice.toggle('agent-composer')
  }, [openAgentSettings, rpc])

  const handleVoiceButtonContextMenu = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault()
      const voice = agentVoiceRef.current
      if (voice.isActive) {
        voiceDraftSnapshotRef.current = null
        voice.cancel({ silent: true })
      } else {
        openAgentSettings('voice')
      }
    },
    [openAgentSettings]
  )

  const fileMentionMenuOpen = Boolean(
    activeFileMention && !fileMentionDismissed && !isCurrentSessionReadOnly
  )
  const slashMenuOpen = Boolean(
    !fileMentionMenuOpen && slashQuery && !slashDismissed && filteredSlashCommands.length > 0
  )
  slashMenuOpenRef.current = slashMenuOpen
  fileMentionMenuOpenRef.current = fileMentionMenuOpen
  const showComposerShortcutHint = !composerFocused && !isCurrentSessionReadOnly

  useEffect(() => {
    setSlashActiveIdx(0)
  }, [slashQuery?.query])

  useEffect(() => {
    setFileMentionActiveIdx(0)
  }, [activeFileMention?.query, fileSearchCwd])

  useEffect(() => {
    if (!fileMentionMenuOpen && !slashMenuOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (composerBoxRef.current && !composerBoxRef.current.contains(e.target as Node)) {
        setFileMentionDismissed(true)
        setSlashDismissed(true)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [fileMentionMenuOpen, slashMenuOpen])

  const fileMentionQueryText = activeFileMention?.query ?? ''
  const fileSuggestIsStale =
    fileMentionMenuOpen &&
    (fileSuggestResolved === null ||
      fileSuggestResolved.query !== fileMentionQueryText ||
      fileSuggestResolved.cwd !== fileSearchCwd)
  const effectiveFileSuggestLoading =
    fileMentionMenuOpen && (fileSuggestLoading || fileSuggestIsStale)
  const visibleFileSuggestions = fileSuggestIsStale ? [] : fileSuggestions

  useEffect(() => {
    if (!fileMentionMenuOpen) {
      setFileSuggestLoading(false)
      setFileSuggestResolved(null)
      return
    }
    if (fileSuggestRootRef.current !== fileSearchCwd) {
      fileSuggestRootRef.current = fileSearchCwd
      setFileSuggestions([])
      setFileSuggestResolved(null)
      setFileSuggestRootPath(fileSearchCwd)
    }
    const seq = ++fileSuggestSeqRef.current
    setFileSuggestLoading(true)
    setFileSuggestError(null)
    let cancelled = false
    const delayMs = fileMentionQueryText === '' ? 0 : 120
    const timer = setTimeout(() => {
      void rpc
        .invoke<AgentFileSuggestionsResponse>('agent.suggestFiles', {
          cwd: fileSearchCwd || undefined,
          sessionId: activeSessionId ?? undefined,
          query: fileMentionQueryText,
          limit: 50,
          includeFiles: true,
          includeDirectories: true,
        })
        .then((res) => {
          if (cancelled || seq !== fileSuggestSeqRef.current) return
          const entries = Array.isArray(res?.entries) ? res.entries : []
          setFileSuggestions(entries)
          setFileSuggestResolved({ query: fileMentionQueryText, cwd: fileSearchCwd })
          setFileSuggestRootPath(res?.rootPath ?? fileSearchCwd)
          setFileSuggestError(res?.error ?? null)
          setFileMentionActiveIdx((idx) =>
            entries.length === 0 ? 0 : Math.min(idx, entries.length - 1)
          )
          setFileSuggestLoading(false)
        })
        .catch((err) => {
          if (cancelled || seq !== fileSuggestSeqRef.current) return
          setFileSuggestions([])
          setFileSuggestResolved({ query: fileMentionQueryText, cwd: fileSearchCwd })
          setFileSuggestError(err instanceof Error ? err.message : String(err))
          setFileSuggestLoading(false)
        })
    }, delayMs)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [rpc, fileMentionMenuOpen, fileMentionQueryText, fileSearchCwd, activeSessionId, fileSuggestRetryTick])

  const handleSelectFileMention = useCallback(
    (entry: AgentFileSuggestionEntry) => {
      const liveText = inputRef.current
      const liveCursor = textareaRef.current?.selectionStart ?? cursorPos
      const liveMention = findActiveFileMention(liveText, liveCursor) ?? activeFileMention
      if (!liveMention) return
      const next = applyFileMentionSelection(liveText, liveMention, entry.path)
      setDraftInput(next.text)
      setCursorPos(next.cursorPos)
      setFileMentionDismissed(false)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        try {
          el.setSelectionRange(next.cursorPos, next.cursorPos)
        } catch {
          // ignore
        }
      })
    },
    [cursorPos, activeFileMention]
  )

  const handleBrowseLocalFiles = useCallback(async () => {
    const picked = await rpc
      .invoke<string[]>('agent.pickFiles', fileSearchCwd || undefined)
      .catch(() => [])
    if (!Array.isArray(picked) || picked.length === 0) return
    const mentionPaths = picked
      .map((p) => toMentionPath(p, fileSearchCwd))
      .filter((p) => p.length > 0)
    if (mentionPaths.length === 0) return
    const liveText = inputRef.current
    const liveCursor = textareaRef.current?.selectionStart ?? cursorPos
    const liveMention = findActiveFileMention(liveText, liveCursor)
    const next = insertMultipleFileMentions(liveText, liveMention, liveCursor, mentionPaths)
    setDraftInput(next.text)
    setCursorPos(next.cursorPos)
    setFileMentionDismissed(false)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      try {
        el.setSelectionRange(next.cursorPos, next.cursorPos)
      } catch {
        // ignore
      }
    })
  }, [rpc, fileSearchCwd, cursorPos])

  const handleTriggerAtButton = useCallback(() => {
    if (isCurrentSessionReadOnlyRef.current) return
    const liveText = inputRef.current
    const liveCursor = textareaRef.current?.selectionStart ?? cursorPos
    const next = insertAtTrigger(liveText, liveCursor)
    setDraftInput(next.text)
    setCursorPos(next.cursorPos)
    setSlashDismissed(true)
    setFileMentionDismissed(false)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      try {
        el.setSelectionRange(next.cursorPos, next.cursorPos)
      } catch {
        // ignore
      }
    })
  }, [cursorPos])

  const handleRemoveFileMentionChip = useCallback((token: ParsedFileMentionToken) => {
    const liveText = inputRef.current
    const nextText = removeFileMentionToken(liveText, token)
    const nextCursor = Math.min(token.start, nextText.length)
    setDraftInput(nextText)
    setCursorPos(nextCursor)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      try {
        el.setSelectionRange(nextCursor, nextCursor)
      } catch {
        // ignore
      }
    })
  }, [])

  const handleApplySlashCommand = useCallback(
    (cmd: AgentSlashCommand) => {
      if (!slashQuery) return
      if (cmd.source === 'client' && cmd.execution === 'immediate') {
        void sendPrompt(`/${cmd.name}`)
        return
      }
      const next = applySlashCommandSelection(input, slashQuery, cmd)
      setDraftInput(next)
      setCursorPos(next.length)
      setSlashDismissed(false)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(next.length, next.length)
      })
    },
    [slashQuery, input, sendPrompt]
  )

  const handleQuestionRespond = async (
    questionId: string,
    action: AgentQuestionResponse['action'],
    explicitContent?: Record<string, AgentQuestionValue>
  ) => {
    const content = action === 'accept' ? (explicitContent ?? questionDrafts[questionId]) : undefined
    setPendingQuestions((prev) => prev.filter((q) => q.questionId !== questionId))
    setQuestionDrafts((prev) => {
      if (!(questionId in prev)) return prev
      const next = { ...prev }
      delete next[questionId]
      return next
    })
    await rpc.invoke('agent.respondQuestion', questionId, { action, content }).catch(() => undefined)
  }

  const activeRunForSession = agentStatus.activeRuns.find((r) => r.sessionId === activeSessionId)
  const visibleApprovals = pendingApprovals.filter(
    (a) => !activeSessionId || a.sessionId === activeSessionId
  )
  const visibleQuestions = pendingQuestions.filter(
    (q) => !activeSessionId || q.sessionId === activeSessionId
  )
  const pendingApprovalSessionIds = useMemo(
    () => new Set(pendingApprovals.map((a) => a.sessionId)),
    [pendingApprovals]
  )
  const pendingQuestionSessionIds = useMemo(
    () => new Set(pendingQuestions.map((q) => q.sessionId)),
    [pendingQuestions]
  )
  const sessionById = useMemo(() => {
    const map = new Map<string, AgentSessionMeta>()
    for (const s of sessions) map.set(s.id, s)
    return map
  }, [sessions])
  const workspacesById = useMemo(() => {
    const map = new Map<string, AgentWorkspace>()
    for (const w of workspaces) map.set(w.id, w)
    return map
  }, [workspaces])
  const runningSessionIds = useMemo(
    () => new Set(agentStatus.activeRuns.map((r) => r.sessionId)),
    [agentStatus.activeRuns]
  )
  const switcherSessions = useMemo(() => {
    if (!switcherState.open) return []
    const list: AgentSessionMeta[] = []
    for (const id of switcherState.sessionIds) {
      const s = sessionById.get(id)
      if (s && !s.archived && !s.tabArchived) list.push(s)
    }
    return list
  }, [switcherState.open, switcherState.sessionIds, sessionById])
  const groupTabCountBySessionId = useMemo(() => {
    const map = new Map<string, number>()
    const counts = new Map<string, number>()
    for (const s of sessions) {
      if (s.archived || s.tabArchived || s.sessionKind === 'router') continue
      const gid = s.groupId ?? s.id
      counts.set(gid, (counts.get(gid) ?? 0) + 1)
    }
    for (const s of switcherSessions) {
      const gid = s.groupId ?? s.id
      map.set(s.id, counts.get(gid) ?? 1)
    }
    return map
  }, [sessions, switcherSessions])
  const clampedSwitcherIndex =
    switcherSessions.length > 0
      ? Math.min(switcherState.selectedIndex, switcherSessions.length - 1)
      : 0

  const handleSelectSession = useCallback(
    (id: string, opts?: { focusComposer?: boolean }) => {
      setSelectedArchivedSubrouterId(null)
      if (id === activeSessionIdRef.current && activeSessionRef.current?.id === id) {
        if (opts?.focusComposer) {
          requestAnimationFrame(() => textareaRef.current?.focus())
        }
        return
      }
      const picked = sessionsRef.current.find((s) => s.id === id)
      if (picked?.sessionKind !== 'router') {
        userOverrodeSearchRoleRef.current = true
      }
      const cached = sessionDetailCacheRef.current.get(id)
      if (cached) {
        userChangedTargetForSessionRef.current = false
        switchDraftForSession(id)
        setPendingUserMessage(null)
        setQueuedMessages([])
        setErrorBanner(null)
        flushDraftImmediate(null)
        activeSessionIdRef.current = id
        activeSessionRef.current = cached
        cacheSessionDetail(cached)
        setActiveSessionId(id)
        setActiveSession(cached)
        touchKeepAlive(id)
        void loadSession(id, { switchedFromCache: true })
      } else {
        void loadSession(id)
      }
      if (opts?.focusComposer) {
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
    },
    [loadSession, switchDraftForSession, flushDraftImmediate, cacheSessionDetail, touchKeepAlive]
  )

  const cancelSessionSwitcher = useCallback(() => {
    updateSwitcherState(CLOSED_SESSION_SWITCHER)
  }, [updateSwitcherState])

  const commitSessionSwitch = useCallback(
    (targetSessionId?: string | null) => {
      updateSwitcherState(CLOSED_SESSION_SWITCHER)
      if (!targetSessionId) return
      if (targetSessionId === activeSessionIdRef.current) {
        requestAnimationFrame(() => textareaRef.current?.focus())
        return
      }
      if (sessionsRef.current.some((s) => s.id === targetSessionId && !s.archived && !s.tabArchived)) {
        handleSelectSession(targetSessionId, { focusComposer: true })
      }
    },
    [updateSwitcherState, handleSelectSession]
  )

  const focusComposerInput = useCallback(() => {
    if (activeSessionRef.current?.archived || activeSessionRef.current?.tabArchived) return
    if (switcherStateRef.current.open) {
      updateSwitcherState(CLOSED_SESSION_SWITCHER)
    }
    setModelPickerOpen(false)
    setReasoningPopoverOpen(false)
    setPolicyPopoverOpen(false)
    const el = textareaRef.current
    if (!el || el.disabled) return
    el.focus()
    const len = el.value.length
    try {
      el.setSelectionRange(len, len)
    } catch {
      // ignore
    }
    setCursorPos(len)
    setComposerFocused(true)
  }, [updateSwitcherState])

  useEffect(() => {
    if (!active || exiting) {
      if (switcherStateRef.current.open) {
        updateSwitcherState(CLOSED_SESSION_SWITCHER)
      }
      setComposerFocused(false)
      setAltKeyHeld(false)
      void rpc
        .invoke('agent.setFocusedSession', null, {
          chatActive: false,
          sourceId: panelFocusSourceIdRef.current,
        })
        .catch(() => undefined)
      return
    }
    const windowFocused = typeof document === 'undefined' || document.hasFocus()
    void rpc
      .invoke('agent.setFocusedSession', windowFocused ? activeSessionId : null, {
        chatActive: windowFocused,
        sourceId: panelFocusSourceIdRef.current,
      })
      .catch(() => undefined)
    const hasUnread = Boolean(
      windowFocused &&
        activeSessionId &&
        ((activeSessionRef.current?.id === activeSessionId && activeSessionRef.current?.unread) ||
          sessionsRef.current.some((s) => s.id === activeSessionId && s.unread))
    )
    if (activeSessionId && hasUnread) {
      void rpc.invoke('agent.markSessionRead', activeSessionId).catch(() => undefined)
      setSessions((prev) =>
        prev.map((s) => (s.id === activeSessionId ? { ...s, unread: undefined } : s))
      )
      setActiveSession((cur) =>
        cur && cur.id === activeSessionId && cur.unread ? { ...cur, unread: undefined } : cur
      )
    }
    return () => {
      void rpc
        .invoke('agent.setFocusedSession', null, {
          chatActive: false,
          sourceId: panelFocusSourceIdRef.current,
        })
        .catch(() => undefined)
    }
  }, [rpc, active, exiting, activeSessionId, updateSwitcherState])

  useEffect(() => {
    if (activeSession?.archived || activeSession?.tabArchived) {
      setComposerFocused(false)
    }
  }, [activeSession?.archived, activeSession?.tabArchived])

  useEffect(() => {
    if (!active || exiting) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt') {
        setAltKeyHeld(true)
      }
      if (isFocusComposerShortcutEvent(e)) {
        e.preventDefault()
        e.stopPropagation()
        focusComposerInput()
        return
      }
      if (!switcherStateRef.current.open && !memoryModalOpenRef.current && !e.repeat) {
        const targetEl = e.target as HTMLElement | null
        const isOtherEditableTarget =
          Boolean(targetEl && targetEl !== textareaRef.current) &&
          (targetEl!.tagName === 'INPUT' ||
            targetEl!.tagName === 'TEXTAREA' ||
            targetEl!.tagName === 'SELECT' ||
            targetEl!.isContentEditable)
        if (!isOtherEditableTarget && isAddAgentTabShortcutEvent(e)) {
          e.preventDefault()
          e.stopPropagation()
          setModelPickerOpen(false)
          setReasoningPopoverOpen(false)
          setPolicyPopoverOpen(false)
          setSlashDismissed(true)
          setFileMentionDismissed(true)
          void handleQuickAddAgentTabRef.current?.()
          return
        }
        if (!isOtherEditableTarget && isNewSessionShortcutEvent(e)) {
          e.preventDefault()
          e.stopPropagation()
          setModelPickerOpen(false)
          setReasoningPopoverOpen(false)
          setPolicyPopoverOpen(false)
          setSlashDismissed(true)
          setFileMentionDismissed(true)
          const wsId = resolveDefaultNewSessionWorkspaceId(
            sessionsRef.current,
            workspacesRef.current,
            activeSessionIdRef.current
          )
          userOverrodeSearchRoleRef.current = true
          void handleCreateSessionRef.current?.(wsId)
          return
        }
      }
      if (
        !switcherStateRef.current.open &&
        !e.isComposing &&
        !e.repeat &&
        activeSessionRef.current?.sessionKind !== 'router'
      ) {
        const tabs = activeGroupTabsRef.current
        const targetIdx = resolveAltDigitTabIndex(e, tabs.length)
        if (targetIdx !== null) {
          e.preventDefault()
          e.stopPropagation()
          setModelPickerOpen(false)
          setReasoningPopoverOpen(false)
          setPolicyPopoverOpen(false)
          setSlashDismissed(true)
          setFileMentionDismissed(true)
          const targetTab = tabs[targetIdx]
          if (targetTab && targetTab.id !== activeSessionIdRef.current) {
            const wasFocused =
              typeof document !== 'undefined' && document.activeElement === textareaRef.current
            handleSelectSession(targetTab.id, { focusComposer: wasFocused })
          }
          return
        }
      }
      if (isCtrlTabEvent(e)) {
        e.preventDefault()
        e.stopPropagation()
        if (!switcherStateRef.current.open) {
          setModelPickerOpen(false)
          setReasoningPopoverOpen(false)
          setPolicyPopoverOpen(false)
          setSlashDismissed(true)
          setFileMentionDismissed(true)
        }
        const orderedSessionIds = switcherStateRef.current.open
          ? switcherStateRef.current.sessionIds
          : buildRecentSwitchableSessions({
              sessions: sessionsRef.current,
              activeSessionId: activeSessionIdRef.current,
              primarySearchRouterSessionId: primarySearchRouterSessionIdRef.current,
              visitTimes: sessionVisitTimesRef.current,
              activeTabByGroup: activeTabByGroupRef.current,
              routers: routersRef.current,
            }).map((s) => s.id)
        const next = openOrStepSessionSwitcher(switcherStateRef.current, {
          orderedSessionIds,
          activeSessionId: activeSessionIdRef.current,
          direction: e.shiftKey ? 'prev' : 'next',
        })
        updateSwitcherState(next)
        return
      }

      if (!switcherStateRef.current.open) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        cancelSessionSwitcher()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        commitSessionSwitch(getSelectedSwitcherSessionId(switcherStateRef.current))
      } else if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'next'))
      } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'prev'))
      } else if (e.key === 'Home') {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'first'))
      } else if (e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'last'))
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') {
        setAltKeyHeld(false)
      }
      if (
        switcherStateRef.current.open &&
        (e.key === 'Control' || (e.key === 'Tab' && !e.ctrlKey))
      ) {
        e.preventDefault()
        commitSessionSwitch(getSelectedSwitcherSessionId(switcherStateRef.current))
      }
    }
    const onBlur = () => {
      setComposerFocused(false)
      setAltKeyHeld(false)
      void rpc
        .invoke('agent.setFocusedSession', null, {
          chatActive: false,
          sourceId: panelFocusSourceIdRef.current,
        })
        .catch(() => undefined)
      if (switcherStateRef.current.open) {
        cancelSessionSwitcher()
      }
    }
    const onFocus = () => {
      setComposerFocused(
        typeof document !== 'undefined' && document.activeElement === textareaRef.current
      )
      const sid = activeSessionIdRef.current
      void rpc
        .invoke('agent.setFocusedSession', sid, {
          chatActive: true,
          sourceId: panelFocusSourceIdRef.current,
        })
        .catch(() => undefined)
      if (sid) {
        const hasUnread =
          (activeSessionRef.current?.id === sid && Boolean(activeSessionRef.current?.unread)) ||
          sessionsRef.current.some((s) => s.id === sid && Boolean(s.unread))
        if (hasUnread) {
          void rpc.invoke('agent.markSessionRead', sid).catch(() => undefined)
          setSessions((prev) =>
            prev.map((s) => (s.id === sid ? { ...s, unread: undefined } : s))
          )
          setActiveSession((cur) =>
            cur && cur.id === sid && cur.unread ? { ...cur, unread: undefined } : cur
          )
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
    }
  }, [
    rpc,
    active,
    exiting,
    handleSelectSession,
    updateSwitcherState,
    cancelSessionSwitcher,
    commitSessionSwitch,
    focusComposerInput,
  ])

  const handleResizeSidebar = useCallback((w: number) => {
    setSidebarWidth(w)
    try {
      window.localStorage.setItem('sa.agent.sidebarWidth', String(w))
    } catch {
      // 忽略
    }
  }, [])

  const handleCreateSession = async (workspaceId?: string) => {
    if (creatingSessionRef.current) return
    setSelectedArchivedSubrouterId(null)
    creatingSessionRef.current = true
    try {
      const targetWs = workspaceId
        ? workspacesRef.current.find((w) => w.id === workspaceId)
        : undefined
      const cfg = agentConfigRef.current
      const target = composerTargetRef.current
      const wsDefaultRuntime = targetWs?.defaultRuntimeId?.trim()
      const wsRuntimeUsable =
        wsDefaultRuntime === 'builtin' ||
        Boolean(wsDefaultRuntime && cfg?.externalRuntimes?.[wsDefaultRuntime]?.enabled)
      const useWsRuntime = Boolean(wsRuntimeUsable && wsDefaultRuntime)
      const runtimeId = useWsRuntime
        ? wsDefaultRuntime!
        : target.providerKind === 'acp'
          ? target.providerId
          : 'builtin'
      const matchComposer =
        !useWsRuntime ||
        (runtimeId === 'builtin'
          ? target.providerKind === 'llm'
          : target.providerKind === 'acp' && target.providerId === runtimeId)
      const createModeId =
        runtimeId !== 'builtin' && matchComposer
          ? (acpModeIdRef.current || cfg?.defaultModeByRuntime?.[runtimeId] || undefined)
          : undefined
      const createEffort =
        matchComposer && reasoningEffortRef.current && reasoningEffortRef.current !== 'default'
          ? reasoningEffortRef.current
          : undefined
      const created = await rpc
        .invoke<AgentSessionDetail>('agent.createSession', {
          runtimeId,
          providerKind: runtimeId === 'builtin' ? 'llm' : 'acp',
          ...(runtimeId === 'builtin'
            ? matchComposer && target.providerId
              ? { providerId: target.providerId }
              : {}
            : { providerId: runtimeId }),
          ...(matchComposer && target.modelId ? { modelId: target.modelId } : {}),
          ...(createEffort ? { reasoningEffort: createEffort } : {}),
          ...(createModeId ? { modeId: createModeId } : {}),
          ...(workspaceId ? { workspaceId } : {}),
        })
        .catch(() => null)
      if (created) {
        userChangedTargetForSessionRef.current = false
        switchDraftForSession(created.id)
        flushDraftImmediate(null)
        setPendingUserMessage(null)
        setQueuedMessages([])
        setErrorBanner(null)
        activeSessionIdRef.current = created.id
        activeSessionRef.current = created
        setActiveSessionId(created.id)
        setActiveSession(created)
        await refreshSessions()
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
    } finally {
      creatingSessionRef.current = false
    }
  }
  handleCreateSessionRef.current = handleCreateSession

  const handleArchiveSession = useCallback(
    async (sessionId: string) => {
      const targetMeta = sessionsRef.current.find((s) => s.id === sessionId)
      const targetGroupId = targetMeta?.groupId
      const archived = await rpc
        .invoke<AgentSessionMeta | null>('agent.archiveSession', sessionId, true)
        .catch(() => null)
      if (!archived) return
      draftTextBySessionRef.current.delete(sessionId)
      draftImagesBySessionRef.current.delete(sessionId)
      if (targetGroupId) {
        for (const s of sessionsRef.current) {
          if (s.groupId === targetGroupId) {
            draftTextBySessionRef.current.delete(s.id)
            draftImagesBySessionRef.current.delete(s.id)
          }
        }
      }
      const rest = await refreshSessions()
      const activeWasInGroup =
        activeSessionIdRef.current === sessionId ||
        Boolean(targetGroupId && activeSessionRef.current?.groupId === targetGroupId)
      if (activeWasInGroup) {
        setPendingUserMessage(null)
        setQueuedMessages([])
        flushDraftImmediate(null)
        const fallback =
          rest.find((s) => !s.archived && !s.tabArchived && s.sessionKind !== 'router') ??
          rest.find((s) => !s.archived && !s.tabArchived)
        if (fallback) {
          await loadSession(fallback.id)
        } else {
          loadSessionSeqRef.current += 1
          activeSessionIdRef.current = null
          activeSessionRef.current = null
          setActiveSessionId(null)
          setActiveSession(null)
        }
      }
      showNotice(l('已归档「{title}」', 'Archived "{title}"', { title: archived.groupTitle ?? archived.title }))
    },
    [rpc, refreshSessions, loadSession, flushDraftImmediate, showNotice, l]
  )

  const handleAddAgentToTab = useCallback(
    async (opts: AddAgentToSessionOptions & { seedFromCurrent?: boolean }) => {
      const targetId = activeSessionRef.current?.groupId ?? activeSessionIdRef.current
      if (!targetId) return
      const { seedFromCurrent, ...rest } = opts
      const res = await rpc
        .invoke<{
          ok: boolean
          groupId?: string
          session?: AgentSessionDetail
          error?: string
        }>('agent.addAgentToSession', targetId, {
          ...rest,
          ...(seedFromCurrent && activeSessionIdRef.current
            ? { seedFromSessionId: activeSessionIdRef.current }
            : {}),
        })
        .catch(() => null)
      if (!res?.ok || !res.session) {
        showNotice(res?.error || l('添加 Agent 页签失败', 'Failed to add Agent tab'))
        return
      }
      await refreshSessions()
      await loadSession(res.session.id)
      requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [rpc, refreshSessions, loadSession, showNotice, l]
  )

  const handleQuickAddAgentTab = useCallback(async () => {
    if (addingAgentTabRef.current) return
    const cur = activeSessionRef.current
    if (!cur) return
    if (cur.sessionKind === 'router') {
      showNotice(
        l(
          '路由会话不支持添加多 Agent 页签',
          'Router sessions do not support multiple Agent tabs'
        )
      )
      return
    }
    if (cur.archived) {
      showNotice(
        l('已归档会话无法添加 Agent 页签', 'Cannot add Agent tab to an archived session')
      )
      return
    }
    if (activeGroupTabsRef.current.length >= MAX_ACTIVE_AGENTS_PER_SESSION) {
      showNotice(
        l('活跃页签已达上限 ({max})', 'Active tab limit reached ({max})', {
          max: MAX_ACTIVE_AGENTS_PER_SESSION,
        })
      )
      return
    }
    const target = composerTargetRef.current
    const runtimeId = target.providerKind === 'acp' ? target.providerId : 'builtin'
    const reasoningEffort =
      reasoningEffortRef.current && reasoningEffortRef.current !== 'default'
        ? reasoningEffortRef.current
        : undefined
    const modeId =
      target.providerKind === 'acp'
        ? (acpModeIdRef.current ||
          agentConfigRef.current?.defaultModeByRuntime?.[target.providerId] ||
          undefined)
        : undefined
    addingAgentTabRef.current = true
    try {
      await handleAddAgentToTab({
        runtimeId,
        providerKind: target.providerKind,
        ...(target.providerId ? { providerId: target.providerId } : {}),
        ...(target.modelId ? { modelId: target.modelId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(modeId ? { modeId } : {}),
      })
    } finally {
      addingAgentTabRef.current = false
    }
  }, [handleAddAgentToTab, showNotice, l])
  handleQuickAddAgentTabRef.current = handleQuickAddAgentTab

  const handleForkTurn = useCallback(
    async (userMessageId: string) => {
      const sessionId = activeSessionIdRef.current
      if (!sessionId || forkingUserMessageId || rewindingUserMessageId) return
      setForkingUserMessageId(userMessageId)
      try {
        const res = await rpc
          .invoke<ForkSessionTurnResult>('agent.forkSessionTurn', sessionId, userMessageId)
          .catch(() => null)
        if (!res?.ok || !res.session) {
          showNotice(res?.error || l('创建分支失败', 'Failed to fork conversation'))
          void refreshSessionActionsState(sessionId)
          return
        }
        await refreshSessions()
        await loadSession(res.session.id)
        requestAnimationFrame(() => textareaRef.current?.focus())
        showNotice(
          l('已创建分支页签「{label}」', 'Created branch tab "{label}"', {
            label: res.session.tabLabel || l('分支', 'Branch'),
          })
        )
      } finally {
        setForkingUserMessageId(null)
      }
    },
    [
      rpc,
      forkingUserMessageId,
      rewindingUserMessageId,
      refreshSessions,
      loadSession,
      refreshSessionActionsState,
      showNotice,
      l,
    ]
  )

  const handleRegenerateTurn = useCallback(
    async (userMessageId: string) => {
      const sessionId = activeSessionIdRef.current
      if (!sessionId || forkingUserMessageId || rewindingUserMessageId) return
      setErrorBanner(null)
      setRewindingUserMessageId(userMessageId)
      try {
        const res = await rpc
          .invoke<RegenerateSessionTurnResult>(
            'agent.regenerateSessionTurn',
            sessionId,
            userMessageId
          )
          .catch(() => null)
        if (!res?.ok) {
          showNotice(res?.error || l('重新生成失败', 'Failed to regenerate'))
          void refreshSessionActionsState(sessionId)
          return
        }
        await loadSession(sessionId)
        await refreshSessions()
      } finally {
        setRewindingUserMessageId(null)
      }
    },
    [
      rpc,
      forkingUserMessageId,
      rewindingUserMessageId,
      loadSession,
      refreshSessions,
      refreshSessionActionsState,
      showNotice,
      l,
    ]
  )

  const handleRenameAgentTab = useCallback(
    async (sessionId: string, tabLabel: string) => {
      await rpc
        .invoke<AgentSessionMeta | null>('agent.updateSessionTab', sessionId, { tabLabel })
        .catch(() => null)
      await refreshSessions()
      if (activeSessionIdRef.current === sessionId) {
        setActiveSession((cur) =>
          cur && cur.id === sessionId ? { ...cur, tabLabel, tabLabelCustom: true } : cur
        )
      }
    },
    [rpc, refreshSessions]
  )

  const handleArchiveAgentTab = useCallback(
    async (sessionId: string, opts?: { forceCancel?: boolean }) => {
      const res = await rpc
        .invoke<ArchiveAgentTabResult>('agent.archiveAgentTab', sessionId, opts)
        .catch(() => null)
      if (!res) return
      if (!res.ok) {
        if (res.errorCode === 'AGENT_TAB_BUSY') {
          setBusyArchiveSessionId(sessionId)
          return
        }
        showNotice(res.error || l('归档页签失败', 'Failed to archive tab'))
        return
      }
      draftTextBySessionRef.current.delete(sessionId)
      const rest = await refreshSessions()
      if (activeSessionIdRef.current === sessionId) {
        const nextId =
          res.nextActiveSessionId ??
          rest.find(
            (s) =>
              s.groupId === res.groupId && !s.archived && !s.tabArchived && s.id !== sessionId
          )?.id
        if (nextId) {
          await loadSession(nextId)
        }
      }
      showNotice(
        l('已归档页签（可在已归档页签中恢复）', 'Archived tab (restore anytime from Archived Tabs)')
      )
    },
    [rpc, refreshSessions, loadSession, showNotice, l]
  )

  const handleRestoreAgentTab = useCallback(
    async (sessionId: string) => {
      const res = await rpc
        .invoke<RestoreAgentTabResult>('agent.restoreAgentTab', sessionId)
        .catch(() => null)
      if (!res?.ok) {
        showNotice(res?.error || l('恢复页签失败', 'Failed to restore tab'))
        return
      }
      await refreshSessions()
      await loadSession(sessionId)
      showNotice(l('已恢复 Agent 页签', 'Restored Agent tab'))
      requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [rpc, refreshSessions, loadSession, showNotice, l]
  )

  const handleReorderAgentTabs = useCallback(
    async (orderedSessionIds: string[]) => {
      const gid = activeSessionRef.current?.groupId
      if (!gid) return
      await rpc.invoke('agent.reorderSessionTabs', gid, orderedSessionIds).catch(() => undefined)
      await refreshSessions()
    },
    [rpc, refreshSessions]
  )

  const handleArchiveOtherTabs = useCallback(
    async (keepSessionId: string) => {
      const tabs = activeGroupTabsRef.current.filter((t) => t.id !== keepSessionId)
      for (const tab of tabs) {
        await handleArchiveAgentTab(tab.id)
      }
    },
    [handleArchiveAgentTab]
  )

  const handleDuplicateAgentTab = useCallback(
    async (tab: AgentSessionMeta) => {
      await handleAddAgentToTab({
        runtimeId: tab.runtimeId,
        providerKind: tab.providerKind,
        providerId: tab.providerId,
        modelId: tab.modelId,
        reasoningEffort: tab.reasoningEffort,
        modeId: tab.modeId,
        subagentId: tab.subagentId,
        subagentName: tab.subagentName,
        tabLabel: tab.tabLabel ? `${tab.tabLabel} (2)`.slice(0, 32) : undefined,
      })
    },
    [handleAddAgentToTab]
  )

  const handleCancelTabRun = useCallback(
    async (sessionId: string) => {
      const activeRun = agentStatusRef.current.activeRuns.find((r) => r.sessionId === sessionId)
      if (activeRun) {
        await rpc.invoke('agent.cancelRun', activeRun.runId).catch(() => undefined)
      }
    },
    [rpc]
  )

  const handleRelayFromTab = useCallback(
    async (sourceSessionId: string) => {
      const src = sessionsRef.current.find((s) => s.id === sourceSessionId)
      if (!src) return
      await handleAddAgentToTab({
        runtimeId: src.runtimeId,
        providerKind: src.providerKind,
        providerId: src.providerId,
        modelId: src.modelId,
        reasoningEffort: src.reasoningEffort,
        modeId: src.modeId,
        seedFromSessionId: sourceSessionId,
      })
    },
    [handleAddAgentToTab]
  )

  const handleRestoreSession = useCallback(
    async (ses: Pick<AgentSessionMeta, 'id' | 'title' | 'sessionKind'>) => {
      setSelectedArchivedSubrouterId(null)
      if (ses.sessionKind === 'router') {
        const restored = await rpc
          .invoke<AgentSessionDetail | null>('router.restoreSession', ses.id)
          .catch(() => null)
        if (!restored) {
          showNotice(
            l(
              '恢复路由会话失败：目标路由不存在',
              'Failed to restore router session: target router not found'
            )
          )
          return
        }
        loadSessionSeqRef.current += 1
        userChangedTargetForSessionRef.current = false
        flushDraftImmediate(null)
        setPendingUserMessage(null)
        setQueuedMessages([])
        setErrorBanner(null)
        activeSessionIdRef.current = restored.id
        activeSessionRef.current = restored
        setActiveSessionId(restored.id)
        setActiveSession(restored)
        void loadSession(restored.id)
        await Promise.all([refreshSessions(), refreshRouters()])
        showNotice(
          l(
            '已恢复路由会话「{title}」为当前活跃会话',
            'Restored router session "{title}" as active session',
            { title: restored.title }
          )
        )
      } else {
        const restored = await rpc
          .invoke<AgentSessionMeta | null>('agent.archiveSession', ses.id, false)
          .catch(() => null)
        if (!restored) return
        await refreshSessions()
        await loadSession(ses.id)
        showNotice(l('已恢复会话「{title}」', 'Restored session "{title}"', { title: restored.title }))
      }
      requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [rpc, refreshSessions, refreshRouters, loadSession, flushDraftImmediate, showNotice, l]
  )

  const handleSelectRouter = useCallback(
    async (routerId: string) => {
      const targetRouter = routersRef.current.find((r) => r.id === routerId)
      const ses = await rpc
        .invoke<AgentSessionDetail | null>('router.ensureSession', routerId)
        .catch(() => null)
      if (ses) {
        setSelectedArchivedSubrouterId(null)
        userChangedTargetForSessionRef.current = false
        switchDraftForSession(ses.id)
        setPendingUserMessage(null)
        setQueuedMessages([])
        setErrorBanner(null)
        flushDraftImmediate(null)
        activeSessionIdRef.current = ses.id
        activeSessionRef.current = ses
        cacheSessionDetail(ses)
        setActiveSessionId(ses.id)
        setActiveSession(ses)
        touchKeepAlive(ses.id)
        void refreshSessions()
        void loadSession(ses.id, { switchedFromCache: true })
        if (!targetRouter?.archived) {
          requestAnimationFrame(() => textareaRef.current?.focus())
        }
        return
      }
      if (targetRouter?.archived) {
        loadSessionSeqRef.current += 1
        setPendingUserMessage(null)
        setQueuedMessages([])
        setErrorBanner(null)
        flushDraftImmediate(null)
        activeSessionIdRef.current = null
        activeSessionRef.current = null
        setActiveSessionId(null)
        setActiveSession(null)
        setSelectedArchivedSubrouterId(routerId)
        return
      }
      showNotice(
        l(
          '无法打开该路由会话（路由可能已停用或父路由已停用）',
          'Cannot open router session (router or its parent may be disabled)'
        )
      )
    },
    [rpc, switchDraftForSession, flushDraftImmediate, cacheSessionDetail, touchKeepAlive, refreshSessions, loadSession, showNotice, l]
  )

  const handleRestoreSubrouter = useCallback(
    async (routerId: string) => {
      const res = await rpc
        .invoke<{ ok: boolean; router?: RouterAgentConfig; errorCode?: string; error?: string }>(
          'router.restoreSubrouter',
          routerId,
          { clampToParent: true }
        )
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      if (!res?.ok) {
        if (res && 'errorCode' in res && res.errorCode === 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE') {
          showNotice(
            l(
              '父路由作用域已收紧，请前往「设置 → 智能体」调整子路由作用域后恢复',
              'Parent scope was tightened. Please adjust the subrouter scope in Settings → Agents to restore.'
            )
          )
        } else {
          showNotice(res?.error || l('恢复子路由失败', 'Failed to restore subrouter'))
        }
        return
      }
      const restoredName = ('router' in res ? res.router?.name : undefined) ?? routerId
      await Promise.all([refreshRouters(), refreshRouterStatus(), refreshSessions()])
      if (selectedArchivedSubrouterId === routerId) {
        setSelectedArchivedSubrouterId(null)
        void handleSelectRouter(routerId)
      }
      showNotice(l('已恢复子路由「{name}」', 'Restored subrouter "{name}"', { name: restoredName }))
    },
    [rpc, refreshRouters, refreshRouterStatus, refreshSessions, selectedArchivedSubrouterId, handleSelectRouter, showNotice, l]
  )

  useEffect(() => {
    if (!selectedArchivedSubrouterId || routers.length === 0) return
    const target = routers.find((r) => r.id === selectedArchivedSubrouterId)
    if (!target) {
      setSelectedArchivedSubrouterId(null)
    } else if (!target.archived) {
      setSelectedArchivedSubrouterId(null)
      void handleSelectRouter(target.id)
    }
  }, [selectedArchivedSubrouterId, routers, handleSelectRouter])

  const handleResetRouterSession = useCallback(async (routerId?: string) => {
    const binding = agentConfigRef.current?.agents?.searchAgent
    const targetRouterId =
      routerId?.trim() ||
      (binding?.routerId === undefined ? DEFAULT_SEARCH_ROUTER_ID : binding.routerId.trim())
    if (!targetRouterId) {
      showNotice(l('当前未启用搜索路由', 'Search router is currently disabled'))
      return
    }
    const prevSameRouterId =
      activeSessionRef.current?.sessionKind === 'router' &&
      activeSessionRef.current.routerId === targetRouterId
        ? activeSessionRef.current.id
        : undefined
    const res = await rpc
      .invoke<RouterExecuteCommandResult>('router.executeCommand', {
        routerId: targetRouterId,
        command: 'new',
        source: 'sidebar-button',
        ...(prevSameRouterId ? { previousSessionId: prevSameRouterId } : {}),
      })
      .catch(() => null)
    if (!res) {
      showNotice(
        l(
          '开启路由新会话失败：目标路由不存在或未启用',
          'Failed to start new router session: target router not found or disabled'
        )
      )
      return
    }
    if (res.blocked || res.dropped) {
      showNotice(res.message || l('指令已被路由 Hook 拦截', 'Command blocked by router hook'))
      return
    }
    const created = res.session
    if (!created) {
      showNotice(res.message || l('开启路由新会话失败', 'Failed to start new router session'))
      return
    }
    loadSessionSeqRef.current += 1
    setSelectedArchivedSubrouterId(null)
    userChangedTargetForSessionRef.current = false
    draftTextBySessionRef.current.delete(activeSessionIdRef.current ?? DRAFT_NEW_KEY)
    flushDraftImmediate(null)
    setPendingUserMessage(null)
    setQueuedMessages([])
    setErrorBanner(null)
    activeSessionIdRef.current = created.id
    activeSessionRef.current = created
    setActiveSessionId(created.id)
    setActiveSession(created)
    void loadSession(created.id)
    await Promise.all([refreshSessions(), refreshRouters()])
    showNotice(
      l(
        '已归档旧会话，并为路由「{title}」开启新会话',
        'Archived previous session and started a new session for router "{title}"',
        { title: created.title }
      )
    )
    requestAnimationFrame(() => textareaRef.current?.focus())
  }, [rpc, loadSession, flushDraftImmediate, refreshSessions, refreshRouters, showNotice, l])

  const handleApproval = async (approvalId: string, decision: AgentApprovalDecision) => {
    setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId))
    await rpc.invoke('agent.respondApproval', approvalId, decision).catch(() => undefined)
  }

  const handleCancelActiveRun = async () => {
    const targetRunId = activeRunForSession?.runId ?? draft?.runId
    const curSessionId = activeSessionIdRef.current
    if (!targetRunId) {
      setPendingUserMessage(null)
      if (curSessionId) void loadSession(curSessionId)
      void refreshMeta()
      return
    }
    const cancelled = await rpc.invoke<boolean>('agent.cancelRun', targetRunId).catch(() => false)
    if (!cancelled) {
      if (!pendingDraftRef.current || pendingDraftRef.current.runId === targetRunId) {
        flushDraftImmediate(null)
      }
      setPendingUserMessage(null)
      if (curSessionId) void loadSession(curSessionId)
      void refreshMeta()
    }
  }

  const handleCancelQueuedMessage = useCallback(
    async (item: AgentQueuedPromptItem) => {
      await rpc
        .invoke('agent.cancelQueuedMessage', item.sessionId, item.runId)
        .catch(() => undefined)
    },
    [rpc]
  )

  const handlePickImages = useCallback(async () => {
    const picked = await rpc
      .invoke<AgentImageAttachmentInput[]>('agent.pickImages', fileSearchCwd || undefined)
      .catch(() => [])
    if (!Array.isArray(picked) || picked.length === 0) return
    const converted = picked
      .map((item) => attachmentInputToPending(item))
      .filter((x): x is ComposerPendingImage => Boolean(x))
    if (converted.length > 0) mergeIncomingImages(converted)
  }, [rpc, fileSearchCwd, mergeIncomingImages])

  const handleEditQueuedMessage = useCallback(
    async (item: AgentQueuedPromptItem) => {
      const removed = await rpc
        .invoke<AgentQueuedPromptItem | null>(
          'agent.editQueuedMessage',
          item.sessionId,
          item.runId
        )
        .catch(() => null)
      if (!removed) return
      setDraftInput(removed.prompt)
      setCursorPos(removed.prompt.length)
      if (removed.attachments && removed.attachments.length > 0) {
        const restored: ComposerPendingImage[] = []
        for (const att of removed.attachments) {
          const data = await rpc
            .invoke<AgentImageAttachmentData | null>(
              'agent.readImageAttachment',
              removed.sessionId,
              att.id
            )
            .catch(() => null)
          if (!data?.dataUrl) continue
          const pending = attachmentInputToPending({
            kind: 'image',
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            dataBase64: data.dataUrl,
            width: att.width,
            height: att.height,
          })
          if (pending) restored.push(pending)
        }
        if (restored.length > 0) mergeIncomingImages(restored)
      }
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(removed.prompt.length, removed.prompt.length)
      })
    },
    [rpc, mergeIncomingImages]
  )

  const handleSendQueuedNow = useCallback(
    async (item: AgentQueuedPromptItem) => {
      const ok = await rpc
        .invoke<boolean>('agent.sendQueuedNow', item.sessionId, item.runId)
        .catch((err) => {
          setErrorBanner({ message: err instanceof Error ? err.message : String(err) })
          return undefined
        })
      if (ok === false && activeSessionIdRef.current === item.sessionId) {
        const latestQueue = await rpc
          .invoke<AgentQueuedPromptItem[]>('agent.listSessionQueue', item.sessionId)
          .catch(() => null)
        if (Array.isArray(latestQueue)) {
          setQueuedMessages(latestQueue)
        }
      }
    },
    [rpc]
  )

  const copyTextToClipboard = useCallback(
    async (text: string) => {
      try {
        const ok = await rpc.invoke<boolean>('os.writeClipboard', text)
        if (ok) return
      } catch {
        // 降级到浏览器剪贴板 API
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      }
    },
    [rpc]
  )

  const openMemoryModal = useCallback(() => {
    setMemoryModalError(null)
    setMemoryModalOpen(true)
  }, [])

  const closeMemoryModal = useCallback(() => {
    setMemoryModalOpen(false)
    setMemoryModalError(null)
  }, [])

  const handleSaveMemories = async (lines: Array<{ text: string }>) => {
    setMemoryModalSaving(true)
    setMemoryModalError(null)
    try {
      const saved = await rpc.invoke<AgentMemoryEntry[]>('agent.replaceMemories', lines, {
        sourceSessionId: activeSessionId ?? undefined,
      })
      if (Array.isArray(saved)) {
        setMemories(saved)
      } else {
        const next = await rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => [])
        if (Array.isArray(next)) setMemories(next)
      }
      setMemoryModalOpen(false)
      showNotice(l('长期记忆已保存', 'Long-term memory saved'))
    } catch (err) {
      setMemoryModalError(err instanceof Error ? err.message : String(err))
    } finally {
      setMemoryModalSaving(false)
    }
  }

  const renderedMessages = activeSession?.messages ?? []
  const isBusy = Boolean(activeRunForSession || draft || pendingUserMessage)
  const activeWorkspace = activeSession?.workspaceId
    ? workspaces.find((w) => w.id === activeSession.workspaceId) ?? null
    : null
  const activeGroupTabs = useMemo(
    () =>
      getGroupTabs(
        sessions,
        activeSession?.groupId ?? activeSession?.id ?? activeSessionId,
        activeSession
      ),
    [sessions, activeSession, activeSessionId]
  )
  activeGroupTabsRef.current = activeGroupTabs.activeTabs
  const tabBarEnabledLlms = useMemo(
    () => providers.filter((p) => p.enabled !== false),
    [providers]
  )
  const tabBarEnabledAcps = useMemo(
    () =>
      Object.entries(agentConfig?.externalRuntimes ?? {}).filter(
        ([id, c]) =>
          c.enabled &&
          ((BUILTIN_ACP_AGENT_IDS as readonly string[]).includes(id) || isLocalAgentRuntimeConfig(c))
      ) as Array<[string, AgentExternalRuntimeConfig]>,
    [agentConfig?.externalRuntimes]
  )
  const deckDirs = getDeckDirections(deckState?.pagerSide ?? deckConfig?.pagerSide ?? 'right')
  const enterKeyLabel = deckDirs.enterDir === 'r' ? 'Win+→' : 'Win+←'
  const searchAgentBinding = agentConfig?.agents?.searchAgent ?? null
  const primarySearchRouterSessionId = useMemo(() => {
    const targetId =
      searchAgentBinding?.routerId === undefined
        ? DEFAULT_SEARCH_ROUTER_ID
        : searchAgentBinding.routerId
    return targetId
      ? routers.find((r) => r.id === targetId)?.persistentSessionId
      : undefined
  }, [searchAgentBinding?.routerId, routers])
  primarySearchRouterSessionIdRef.current = primarySearchRouterSessionId

  const handleStreamSelectStarterPrompt = useCallback(
    (sample: string) => {
      void sendPrompt(sample)
    },
    [sendPrompt]
  )
  const handleStreamRetryPrompt = useCallback(
    (prompt: string) => {
      void sendPrompt(prompt)
    },
    [sendPrompt]
  )
  const handleStreamPreviewImage = useCallback((img: ConversationImagePreviewItem) => {
    setLightboxImage(img)
  }, [])
  const handleStreamDismissError = useCallback(() => {
    setErrorBanner(null)
  }, [])
  const handleStreamFallbackToBuiltin = useCallback(() => {
    handleComposerTargetChange({
      providerKind: 'llm',
      providerId: activeProviderIdRef.current,
      modelId: activeProviderModelRef.current,
    })
    setErrorBanner(null)
  }, [handleComposerTargetChange])
  const handleStreamForkTurn = useCallback(
    (msgId: string) => {
      void handleForkTurn(msgId)
    },
    [handleForkTurn]
  )
  const handleStreamRegenerateTurn = useCallback(
    (msgId: string) => {
      void handleRegenerateTurn(msgId)
    },
    [handleRegenerateTurn]
  )

  const panelBody = (
    <>
      {/* 顶栏 */}
      <header
        className="h-12 shrink-0 flex items-center gap-2 px-3"
        style={{ borderBottom: '1px solid var(--desk-separator)' }}
      >
        <button
          onClick={() => setDrawerOpen((v) => !v)}
          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
          title={l('切换会话列表', 'Toggle session list')}
          aria-label={l('切换会话列表', 'Toggle session list')}
        >
          <PanelLeft size={14} />
        </button>

        <Bot size={17} style={{ color: 'var(--desk-accent)' }} className="shrink-0" />
        <span className="desk-title shrink-0">{l('桌面智体', 'Desktop Agent')}</span>
        {activeWorkspace && (
          <span className="desk-chip shrink-0 flex items-center gap-1" title={activeWorkspace.rootPath || activeWorkspace.name}>
            <span
              className="w-1.5 h-1.5 rounded-full"
              style={{ background: activeWorkspace.color || 'var(--desk-accent)' }}
            />
            {activeWorkspace.name}
          </span>
        )}

        {agentStatus.runningCount > 0 && (
          <span className="desk-chip shrink-0 flex items-center gap-1" style={{ color: 'var(--desk-accent)' }}>
            <Loader2 size={11} className="animate-spin" />
            {l('运行中 {count}', 'Running {count}', { count: agentStatus.runningCount })}
          </span>
        )}
        {agentStatus.waitingApprovalCount > 0 && (
          <span
            className="desk-chip shrink-0"
            style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
          >
            {l('待审批 {count}', 'Awaiting approval {count}', {
              count: agentStatus.waitingApprovalCount,
            })}
          </span>
        )}
        {initialContext?.targetPluginId && (
          <span className="desk-chip shrink-0" title={l('上下文目标挂件', 'Target widget')}>
            <Sparkles size={10} />
            {initialContext.targetPluginId}
          </span>
        )}

        <div className="flex-1" />

        {isHome && overlayMode ? (
          <>
            {onOpenRouterViewer && (
              <button
                type="button"
                data-overlay-drawer-router-btn="true"
                onClick={onOpenRouterViewer}
                className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                title={l('路由查看 ({key})', 'Router Viewer ({key})', {
                  key: (overlayPagerSide ?? deckState?.pagerSide ?? 'right') === 'left' ? 'Win+→' : 'Win+←',
                })}
              >
                <span>{l('路由查看', 'Router Viewer')}</span>
                <kbd className="desk-kbd hidden lg:inline">
                  {(overlayPagerSide ?? deckState?.pagerSide ?? 'right') === 'left' ? 'Win+→' : 'Win+←'}
                </kbd>
              </button>
            )}
            {onSwitchToDeck && (
              <button
                type="button"
                data-overlay-drawer-retract-btn="true"
                onClick={onSwitchToDeck}
                className="desk-btn desk-btn-sm desk-pressable"
                title={l('收起 ({key})', 'Retract ({key})', {
                  key: (overlayPagerSide ?? deckState?.pagerSide ?? 'right') === 'left' ? 'Win+←' : 'Win+→',
                })}
              >
                {(overlayPagerSide ?? deckState?.pagerSide ?? 'right') === 'left' && <ChevronLeft size={13} />}
                <span>{l('收起', 'Retract')}</span>
                <kbd className="desk-kbd hidden lg:inline">
                  {(overlayPagerSide ?? deckState?.pagerSide ?? 'right') === 'left' ? 'Win+←' : 'Win+→'}
                </kbd>
                {(overlayPagerSide ?? deckState?.pagerSide ?? 'right') !== 'left' && <ChevronRight size={13} />}
              </button>
            )}
          </>
        ) : (
          isHome && onSwitchToDeck && (
            <button
              onClick={onSwitchToDeck}
              className="desk-btn desk-btn-sm desk-pressable"
              title={l('切换到窗口翻页 ({key})', 'Switch to Deck ({key})', { key: enterKeyLabel })}
            >
              {deckDirs.enterDir === 'l' && <ChevronLeft size={13} />}
              <Layers size={13} style={{ color: 'var(--desk-accent)' }} />
              <span>{l('翻页', 'Deck')}</span>
              {deckState && deckState.pages.length > 0 && (
                <span className="desk-chip tabular-nums">{deckState.pages.length}</span>
              )}
              <kbd className="desk-kbd hidden lg:inline">{enterKeyLabel}</kbd>
              {deckDirs.enterDir === 'r' && <ChevronRight size={13} />}
            </button>
          )
        )}

        {paneState.panes.length > 0 ? (
          <button
            type="button"
            data-session-pane-toggle="true"
            onClick={() => paneState.toggleExpanded()}
            className={`desk-btn desk-btn-sm desk-pressable relative ${
              paneState.isWorkspaceVisible ? 'desk-btn-primary' : 'desk-btn-ghost'
            }`}
            title={l('切换动态分栏 (Ctrl+\\)', 'Toggle dynamic panes (Ctrl+\\)')}
          >
            <PanelRight size={13} />
            <span>{l('分栏', 'Panes')}</span>
            <span className="tabular-nums opacity-85">{paneState.panes.length}</span>
            {!paneState.isWorkspaceVisible && paneState.unreadCount > 0 && (
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ background: 'var(--desk-info)' }}
              />
            )}
          </button>
        ) : activeSessionId ? (
          <div className="relative" ref={paneLauncherWrapRef}>
            <button
              type="button"
              data-session-pane-launcher="true"
              onClick={() => setPaneLauncherOpen((v) => !v)}
              className={`desk-btn desk-btn-sm desk-pressable ${
                paneLauncherOpen ? 'desk-btn-primary' : 'desk-btn-ghost'
              }`}
              title={l('打开分栏查看文件 / Git Diff / 图片', 'Open pane for file / Git Diff / image')}
            >
              <PanelRight size={13} />
              <span>{l('分栏', 'Panes')}</span>
            </button>
            {paneLauncherOpen && (
              <div className="absolute right-0 top-full mt-1 z-40">
                <PaneLauncherMenu
                  rpc={rpc}
                  sessionId={activeSessionId}
                  workspaceRoot={activeWorkspace?.rootPath}
                  recentlyClosed={paneState.recentlyClosed}
                  onOpenPane={paneState.openPane}
                  onOpenFilePane={paneState.openFilePane}
                  onRestoreClosed={paneState.restoreClosedPane}
                  onClose={() => setPaneLauncherOpen(false)}
                />
              </div>
            )}
          </div>
        ) : null}

        <button
          onClick={() => (memoryModalOpen ? closeMemoryModal() : openMemoryModal())}
          className={`desk-btn desk-btn-sm desk-pressable ${memoryModalOpen ? 'desk-btn-primary' : 'desk-btn-ghost'}`}
          title={l('查看与编辑长期记忆', 'View and edit long-term memory')}
        >
          <Brain size={13} />
          <span>{l('记忆', 'Memory')}</span>
        </button>

        <button
          onClick={() => openAgentSettings()}
          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
          title={l('打开独立设置窗口', 'Open Settings window')}
          aria-label={l('设置', 'Settings')}
        >
          <Settings size={14} style={{ color: HEADER_SETTINGS_ICON_COLOR }} />
        </button>

        {!isHome && (
          <button
            onClick={onClose}
            className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
            title={l('关闭 (Esc) · 后台运行不会中止', 'Close (Esc) · Runs continue in the background')}
            aria-label={t('common.close')}
          >
            <X size={14} />
          </button>
        )}
      </header>

      {/* 主三栏内容区 */}
      <div className="flex-1 min-h-0 flex">
        {drawerOpen && (
          <WorkspaceSidebar
            workspaces={workspaces}
            sessions={sessions}
            activeSessionId={activeSessionId}
            primarySearchRouterSessionId={primarySearchRouterSessionId}
            activeTabByGroup={activeTabByGroupRef.current}
            routers={routers}
            routerStatus={routerStatus}
            activeRouterId={activeSidebarRouterId}
            agentStatus={agentStatus}
            pendingApprovalSessionIds={pendingApprovalSessionIds}
            pendingQuestionSessionIds={pendingQuestionSessionIds}
            width={sidebarWidth}
            onResizeWidth={handleResizeSidebar}
            onSelectSession={(id) => handleSelectSession(id)}
            onSelectRouter={(rid) => void handleSelectRouter(rid)}
            onRestoreSubrouter={(rid) => void handleRestoreSubrouter(rid)}
            onCreateSession={(wsId) => {
              userOverrodeSearchRoleRef.current = true
              void handleCreateSession(wsId)
            }}
            onPinSession={(id, pinned) => {
              void rpc.invoke('agent.pinSession', id, pinned).then(() => refreshSessions())
            }}
            onRenameSession={(id, title) => {
              void rpc.invoke('agent.renameSession', id, title).then(() => refreshSessions())
            }}
            onMoveSession={(id, wsId) => {
              void rpc.invoke('agent.moveSessionToWorkspace', id, wsId).then(async () => {
                await refreshSessions()
                if (activeSessionId === id) await loadSession(id)
              })
            }}
            onArchiveSession={(id) => {
              void handleArchiveSession(id)
            }}
            onRestoreSession={(ses) => {
              void handleRestoreSession(ses)
            }}
            onResetRouterSession={(rid) => {
              void handleResetRouterSession(rid)
            }}
            onDeleteSession={(id) => {
              const targetMeta = sessionsRef.current.find((s) => s.id === id)
              const targetGroupId = targetMeta?.groupId
              void rpc.invoke('agent.deleteSession', id).then(async () => {
                const deletedIds: string[] = [id]
                draftTextBySessionRef.current.delete(id)
                if (targetGroupId) {
                  for (const s of sessionsRef.current) {
                    if (s.groupId === targetGroupId) {
                      draftTextBySessionRef.current.delete(s.id)
                      deletedIds.push(s.id)
                    }
                  }
                }
                evictSessionsFromCache(deletedIds)
                const rest = await refreshSessions()
                const activeDeleted =
                  activeSessionIdRef.current === id ||
                  Boolean(targetGroupId && activeSessionRef.current?.groupId === targetGroupId)
                if (activeDeleted) {
                  setPendingUserMessage(null)
                  setQueuedMessages([])
                  const fallback =
                    rest.find((s) => !s.archived && !s.tabArchived && s.sessionKind !== 'router') ??
                    rest.find((s) => !s.archived && !s.tabArchived)
                  if (fallback) await loadSession(fallback.id)
                  else {
                    activeSessionIdRef.current = null
                    activeSessionRef.current = null
                    setActiveSessionId(null)
                    setActiveSession(null)
                  }
                }
              })
            }}
            onCreateWorkspace={async (input) => {
              const created = await rpc.invoke<AgentWorkspace>('agent.createWorkspace', input)
              await refreshSessions()
              return created
            }}
            onUpdateWorkspace={(id, patch) => {
              void rpc.invoke('agent.updateWorkspace', id, patch).then(() => refreshSessions())
            }}
            onDeleteWorkspace={(id) => {
              void rpc.invoke('agent.deleteWorkspace', id).then(() => refreshSessions())
            }}
            onPickDirectory={() => rpc.invoke<string | null>('agent.pickDirectory').catch(() => null)}
            onOpenPath={(dir) => {
              void rpc.invoke('os.openPath', dir).catch(() => undefined)
            }}
            onNotify={showNotice}
          />
        )}

        {/* 对话 + 审批 + 输入框 */}
        <section className="flex-1 min-w-0 flex flex-col min-h-0">
          {activeSession && activeSession.sessionKind !== 'router' && (
            <SessionAgentTabBar
              groupId={activeGroupTabs.groupId}
              activeTabs={
                activeGroupTabs.activeTabs.length > 0 || activeSession.tabArchived
                  ? activeGroupTabs.activeTabs
                  : [activeSession]
              }
              archivedTabs={activeGroupTabs.archivedTabs}
              activeSessionId={activeSessionId}
              runningSessionIds={runningSessionIds}
              pendingApprovalSessionIds={pendingApprovalSessionIds}
              pendingQuestionSessionIds={pendingQuestionSessionIds}
              subagents={agentConfig?.agents?.subagents ?? []}
              enabledLlms={tabBarEnabledLlms}
              enabledAcps={tabBarEnabledAcps}
              altKeyHeld={altKeyHeld}
              busyArchiveSessionId={busyArchiveSessionId}
              onSelectTab={(id) => handleSelectSession(id, { focusComposer: true })}
              onAddAgent={handleAddAgentToTab}
              onRenameTab={handleRenameAgentTab}
              onArchiveTab={handleArchiveAgentTab}
              onArchiveOtherTabs={handleArchiveOtherTabs}
              onRestoreTab={handleRestoreAgentTab}
              onReorderTabs={handleReorderAgentTabs}
              onDuplicateTab={handleDuplicateAgentTab}
              onCancelTabRun={handleCancelTabRun}
              onDismissBusyArchive={() => setBusyArchiveSessionId(null)}
              onRelayFromTab={handleRelayFromTab}
            />
          )}
          {(() => {
            if (activeSession?.sessionKind !== 'router' || !activeSession.routerId) return null
            const activeRouter = routers.find((r) => r.id === activeSession.routerId)
            const policy = activeRouter?.memoryPolicy
            if (
              !policy?.enabled ||
              !policy.injectOnNewSession ||
              agentConfig?.memoryEnabled === false
            ) {
              return null
            }
            const snap = activeSession.injectedMemorySnapshot
            const maxLines = snap?.maxLines ?? policy.maxLines ?? MAX_MEMORY_LINES
            const displayLines = (snap
              ? snap.lines
              : memories.map((m) => m.text)
            )
              .map((line) => normalizeMemoryLine(line))
              .filter(Boolean)
              .slice(0, maxLines)
            const count = displayLines.length
            return (
              <div
                className="px-4 py-1.5 shrink-0"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                <div className="w-full max-w-[880px] mx-auto flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={openMemoryModal}
                      className="flex items-center gap-1.5 cursor-pointer hover:opacity-100 opacity-85"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      <Brain size={12} style={{ color: 'var(--desk-accent)' }} />
                      <span>
                        {snap
                          ? l('已注入长期记忆（{count}/{max} 行）', 'Long-term memory injected ({count}/{max} lines)', {
                              count,
                              max: maxLines,
                            })
                          : l(
                              '首轮对话将自动注入长期记忆（当前 {count}/{max} 行）',
                              'Long-term memory will be injected on first turn ({count}/{max} lines)',
                              { count, max: maxLines }
                            )}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={openMemoryModal}
                      className="text-[10.5px] cursor-pointer hover:opacity-100 opacity-75"
                      style={{ color: 'var(--desk-accent)' }}
                    >
                      {l('查看与编辑', 'View & edit')}
                    </button>
                  </div>
                </div>
              </div>
            )
          })()}
          {paneState.panes.length > 0 && paneState.layoutMode === 'segmented' && (
            <div
              className="px-3 py-1.5 shrink-0 flex justify-center"
              style={{ borderBottom: '1px solid var(--desk-separator)' }}
            >
              <div className="desk-segmented">
                <button
                  type="button"
                  data-active={paneState.segmentedTab === 'chat' ? 'true' : 'false'}
                  onClick={() => paneState.setSegmentedTab('chat')}
                  className="desk-segmented-item"
                >
                  {l('对话', 'Chat')}
                </button>
                <button
                  type="button"
                  data-active={paneState.segmentedTab === 'pane' ? 'true' : 'false'}
                  onClick={() => paneState.setSegmentedTab('pane')}
                  className="desk-segmented-item"
                >
                  <span>{l('分栏', 'Panes')}</span>
                  <span className="tabular-nums">{paneState.panes.length}</span>
                </button>
              </div>
            </div>
          )}
          {paneState.paneNotice && (
            <div
              data-session-pane-notice="true"
              className="px-3 py-1.5 shrink-0 flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)]"
              style={{
                background: 'var(--desk-warning-soft)',
                color: 'var(--desk-warning)',
                borderBottom: '1px solid var(--desk-separator)',
              }}
            >
              <span className="truncate">{paneState.paneNotice}</span>
              <button
                type="button"
                onClick={paneState.clearPaneNotice}
                className="shrink-0 p-0.5 rounded-xs cursor-pointer"
                aria-label={l('关闭提示', 'Dismiss notice')}
              >
                <X size={12} />
              </button>
            </div>
          )}
          <div ref={paneBodyContainerRef} className="flex-1 min-h-0 min-w-0 flex relative overflow-hidden">
          <div
            className={
              paneState.panes.length > 0 &&
              paneState.layoutMode === 'segmented' &&
              paneState.segmentedTab === 'pane'
                ? 'absolute inset-0 flex flex-col min-h-0 invisible pointer-events-none'
                : `flex-1 flex flex-col min-h-0 min-w-0 ${
                    paneState.panes.length > 0 && paneState.expanded && paneState.layoutMode === 'split'
                      ? 'min-w-[360px]'
                      : ''
                  }`
            }
          >
          {isEmptyArchivedSubrouterView && selectedArchivedSubrouterId ? (
            <div
              data-archived-subrouter-empty="true"
              className="flex-1 min-h-0 flex items-center justify-center p-6"
            >
              <div
                className="max-w-[420px] w-full rounded-lg p-5 flex flex-col items-center gap-3 text-center"
                style={{
                  background: 'var(--desk-bg-card-solid)',
                  border: '1px solid var(--desk-border)',
                }}
              >
                <Archive size={22} style={{ color: 'var(--desk-text-secondary)' }} />
                <div className="font-semibold text-[length:var(--desk-fs-md)]">
                  {selectedArchivedSubrouter?.name ?? selectedArchivedSubrouterId}
                </div>
                <div
                  className="text-[length:var(--desk-fs-sm)]"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  {l(
                    '该子路由已归档，且暂无历史消息记录（只读视图）。',
                    'This subrouter is archived and has no message history yet (read-only view).'
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleRestoreSubrouter(selectedArchivedSubrouterId)}
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable inline-flex items-center gap-1"
                >
                  <ArchiveRestore size={12} />
                  <span>{l('恢复子路由', 'Restore Subrouter')}</span>
                </button>
              </div>
            </div>
          ) : keepAlivePool.mountedIds.length === 0 || !activeSessionId ? (
            <ConversationStream
              activeSessionId={activeSessionId}
              messagesSessionId={activeSession?.id ?? null}
              messages={renderedMessages}
              draft={draft}
              pendingUserMessage={pendingUserMessage}
              workspaceCwd={activeWorkspace?.rootPath}
              starterPrompts={starterPrompts}
              onSelectStarterPrompt={handleStreamSelectStarterPrompt}
              onRetryPrompt={handleStreamRetryPrompt}
              onCopyText={copyTextToClipboard}
              getCachedAttachmentUrl={getCachedAttachmentUrl}
              loadAttachmentUrl={loadAttachmentUrl}
              loadToolCallDetail={loadToolCallDetail}
              onPreviewImage={handleStreamPreviewImage}
              errorBanner={errorBanner}
              onDismissError={handleStreamDismissError}
              onFallbackToBuiltin={handleStreamFallbackToBuiltin}
              scrollEndRef={scrollEndRef}
              scrollSnapshotsRef={scrollSnapshotsRef}
              hasOlderMessages={
                activeSessionId ? sessionPaginationById[activeSessionId]?.hasOlder : undefined
              }
              olderEntryCount={
                activeSessionId ? sessionPaginationById[activeSessionId]?.olderEntryCount : undefined
              }
              loadingOlderMessages={Boolean(
                activeSessionId && loadingOlderSessionIds[activeSessionId]
              )}
              onLoadOlderMessages={loadOlderMessagesForSession}
              turnActionsByUserMessageId={
                sessionActionsState?.sessionId === activeSessionId
                  ? sessionActionsState?.turns
                  : undefined
              }
              turnActionsDisabled={isBusy}
              forkingUserMessageId={forkingUserMessageId}
              rewindingUserMessageId={rewindingUserMessageId}
              onForkTurn={handleStreamForkTurn}
              onRegenerateTurn={handleStreamRegenerateTurn}
              onOpenFile={handleChatOpenFile}
              onOpenCodeInPane={handleChatOpenCodeInPane}
              onOpenDiffInPane={handleChatOpenDiffInPane}
            />
          ) : (
            <div className="relative flex-1 min-h-0 overflow-hidden">
              {keepAlivePool.mountedIds.map((sid) => {
                const isPaneActive = sid === activeSessionId
                const paneSession = isPaneActive
                  ? activeSession?.id === sid
                    ? activeSession
                    : sessionDetailCacheRef.current.get(sid) ?? activeSession
                  : sessionDetailCacheRef.current.get(sid) ?? null
                const paneWorkspace = paneSession?.workspaceId
                  ? workspaces.find((w) => w.id === paneSession.workspaceId) ?? null
                  : null
                return (
                  <div
                    key={sid}
                    data-conversation-pane-session={sid}
                    data-conversation-pane-active={isPaneActive ? 'true' : 'false'}
                    aria-hidden={!isPaneActive}
                    inert={!isPaneActive ? true : undefined}
                    className={
                      isPaneActive
                        ? 'absolute inset-0 flex flex-col z-10 visible pointer-events-auto'
                        : 'absolute inset-0 flex flex-col z-0 invisible pointer-events-none'
                    }
                  >
                    <ConversationStream
                      isActive={isPaneActive}
                      activeSessionId={sid}
                      messagesSessionId={paneSession?.id ?? sid}
                      messages={paneSession?.messages ?? EMPTY_MESSAGES}
                      draft={isPaneActive ? draft : null}
                      pendingUserMessage={isPaneActive ? pendingUserMessage : null}
                      workspaceCwd={paneWorkspace?.rootPath}
                      starterPrompts={starterPrompts}
                      onSelectStarterPrompt={handleStreamSelectStarterPrompt}
                      onRetryPrompt={handleStreamRetryPrompt}
                      onCopyText={copyTextToClipboard}
                      getCachedAttachmentUrl={getCachedAttachmentUrl}
                      loadAttachmentUrl={loadAttachmentUrl}
                      loadToolCallDetail={loadToolCallDetail}
                      onPreviewImage={handleStreamPreviewImage}
                      errorBanner={isPaneActive ? errorBanner : null}
                      onDismissError={handleStreamDismissError}
                      onFallbackToBuiltin={handleStreamFallbackToBuiltin}
                      scrollEndRef={isPaneActive ? scrollEndRef : undefined}
                      scrollSnapshotsRef={scrollSnapshotsRef}
                      hasOlderMessages={sessionPaginationById[sid]?.hasOlder}
                      olderEntryCount={sessionPaginationById[sid]?.olderEntryCount}
                      loadingOlderMessages={Boolean(loadingOlderSessionIds[sid])}
                      onLoadOlderMessages={loadOlderMessagesForSession}
                      turnActionsByUserMessageId={
                        isPaneActive && sessionActionsState?.sessionId === sid
                          ? sessionActionsState?.turns
                          : undefined
                      }
                      turnActionsDisabled={isPaneActive ? isBusy : true}
                      forkingUserMessageId={isPaneActive ? forkingUserMessageId : null}
                      rewindingUserMessageId={isPaneActive ? rewindingUserMessageId : null}
                      onForkTurn={handleStreamForkTurn}
                      onRegenerateTurn={handleStreamRegenerateTurn}
                      onOpenFile={handleChatOpenFile}
                      onOpenCodeInPane={handleChatOpenCodeInPane}
                      onOpenDiffInPane={handleChatOpenDiffInPane}
                    />
                  </div>
                )
              })}
            </div>
          )}

          {/* 内联审批卡片 */}
          {visibleApprovals.length > 0 && (
            <div className="px-4 pb-2 shrink-0">
              <div className="w-full max-w-[880px] mx-auto flex flex-col gap-2">
                {visibleApprovals.map((apr) => {
                const isDanger = apr.risk === 'dangerous'
                const detail = buildToolCallDetail({
                  name: apr.toolName,
                  args: apr.args,
                })
                const previewText =
                  detail?.type === 'shell'
                    ? `$ ${detail.command}`
                    : detail?.type === 'edit' || detail?.type === 'write' || detail?.type === 'read'
                      ? detail.filePath || apr.summary
                      : formatJson(apr.args)
                return (
                  <div
                    key={apr.approvalId}
                    className="p-3 rounded-xl flex flex-col gap-2 text-[12px]"
                    style={{
                      background: isDanger ? 'var(--desk-danger-soft)' : 'var(--desk-warning-soft)',
                      border: `1px solid ${isDanger ? 'var(--desk-danger)' : 'var(--desk-warning)'}`,
                    }}
                  >
                    <div className="flex items-center gap-2 flex-wrap">
                      <ShieldAlert
                        size={14}
                        style={{ color: isDanger ? 'var(--desk-danger)' : 'var(--desk-warning)' }}
                      />
                      <span className="font-semibold">{l('请求执行工具', 'Tool Approval Request')}</span>
                      <span className="font-mono">{apr.toolName}</span>
                      <span className="desk-chip">{sourceLabels[apr.source] ?? apr.source}</span>
                      <span className={`desk-chip ${riskMeta[apr.risk].tone}`}>
                        {riskMeta[apr.risk].label}
                      </span>
                    </div>
                    <pre
                      className="desk-chat-selectable select-text p-2 rounded font-mono text-[10.5px] overflow-auto max-h-28 m-0"
                      style={{ background: 'var(--desk-bg-control)' }}
                    >
                      {previewText}
                    </pre>
                    <div className="flex items-center gap-2 justify-end">
                      <button
                        onClick={() => void handleApproval(apr.approvalId, 'deny')}
                        className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
                      >
                        {l('拒绝', 'Deny')}
                      </button>
                      {apr.allowSessionOption && (
                        <button
                          onClick={() => void handleApproval(apr.approvalId, 'allow-session')}
                          className="desk-btn desk-btn-sm desk-pressable"
                        >
                          {l('本会话同类放行', 'Allow for session')}
                        </button>
                      )}
                      <button
                        onClick={() => void handleApproval(apr.approvalId, 'allow-once')}
                        className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                      >
                        {l('允许本次', 'Allow once')}
                      </button>
                    </div>
                  </div>
                )
              })}
              </div>
            </div>
          )}

          {/* 内联交互提问卡片（选项按钮 + 多提问页签） */}
          <AgentQuestionPanel
            questions={visibleQuestions}
            drafts={questionDrafts}
            onChangeField={(questionId, key, value) =>
              setQuestionDrafts((prev) => {
                const q = pendingQuestions.find((item) => item.questionId === questionId)
                const base = prev[questionId] ?? (q ? buildDefaultQuestionValues(q) : {})
                return {
                  ...prev,
                  [questionId]: { ...base, [key]: value },
                }
              })
            }
            onRespond={handleQuestionRespond}
          />

          {/* Paseo 风格的统一输入框 */}
          <div className="px-4 pb-6 pt-1.5 shrink-0">
            <div className="w-full max-w-[880px] mx-auto">
              {queuedMessages.length > 0 && (
                <div
                  className="mb-2 rounded-xl border px-3 py-2 flex flex-col gap-1.5"
                  style={{
                    background: 'var(--desk-bg-control)',
                    borderColor: 'var(--desk-separator)',
                  }}
                  aria-label={l('待发送队列', 'Queued messages')}
                >
                  <div
                    className="flex items-center justify-between text-[11px] font-medium"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    <span>
                      {l('待发送队列 ({count})', 'Queued ({count})', {
                        count: queuedMessages.length,
                      })}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1">
                    {queuedMessages.map((item) => (
                      <div
                        key={item.runId}
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11.5px]"
                        style={{ background: 'var(--desk-bg-hover)' }}
                      >
                        <span className="min-w-0 flex-1 truncate flex items-center gap-1.5" title={item.prompt}>
                          {item.attachments && item.attachments.length > 0 && (
                            <span className="desk-chip h-4 px-1.5 text-[9.5px] shrink-0">
                              {l('图片 ×{count}', 'Images ×{count}', {
                                count: item.attachments.length,
                              })}
                            </span>
                          )}
                          <span className="truncate">
                            {item.prompt || l('（仅图片）', '(Image only)')}
                          </span>
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleSendQueuedNow(item)}
                            className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable inline-flex items-center gap-1"
                            title={l('打断当前回复并立即发送', 'Interrupt current run and send now')}
                            aria-label={l('立即发送', 'Send now')}
                          >
                            <Send size={10} />
                            <span>{l('立即发送', 'Send now')}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleEditQueuedMessage(item)}
                            className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                            title={l('移回输入框编辑', 'Move back to composer to edit')}
                            aria-label={t('common.edit')}
                          >
                            {t('common.edit')}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCancelQueuedMessage(item)}
                            className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                            style={{ color: 'var(--desk-danger)' }}
                            title={l('从队列取消', 'Remove from queue')}
                            aria-label={t('common.cancel')}
                          >
                            {t('common.cancel')}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {Boolean(activeSession?.tabArchived && !activeSession?.archived) && activeSession && (
                <div
                  className="mb-2 rounded-xl border px-3 py-2 flex items-center justify-between gap-2 text-[12px]"
                  style={{
                    background: 'var(--desk-bg-control)',
                    borderColor: 'var(--desk-separator)',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Archive
                      size={13}
                      style={{ color: 'var(--desk-text-secondary)' }}
                      className="shrink-0"
                    />
                    <span className="truncate">
                      {l('该 Agent 页签已归档（只读预览）', 'This Agent tab is archived (read-only preview)')}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRestoreAgentTab(activeSession.id)}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable inline-flex items-center gap-1 shrink-0"
                  >
                    <ArchiveRestore size={12} />
                    <span>{l('恢复此页签', 'Restore Tab')}</span>
                  </button>
                </div>
              )}
              {Boolean(activeRouterForSession?.archived) && activeRouterForSession && (
                <div
                  data-archived-subrouter-banner="true"
                  className="mb-2 rounded-lg border px-3 py-2 flex items-center justify-between gap-2 text-[length:var(--desk-fs-sm)]"
                  style={{
                    background: 'var(--desk-bg-control)',
                    borderColor: 'var(--desk-separator)',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Archive
                      size={13}
                      style={{ color: 'var(--desk-text-secondary)' }}
                      className="shrink-0"
                    />
                    <span className="truncate">
                      {l(
                        '子路由「{name}」已归档（只读预览）',
                        'Subrouter "{name}" is archived (read-only preview)',
                        { name: activeRouterForSession.name }
                      )}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRestoreSubrouter(activeRouterForSession.id)}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable inline-flex items-center gap-1 shrink-0"
                  >
                    <ArchiveRestore size={12} />
                    <span>{l('恢复子路由', 'Restore Subrouter')}</span>
                  </button>
                </div>
              )}
              {Boolean(activeSession?.archived) && activeSession && !activeRouterForSession?.archived && (
                <div
                  className="mb-2 rounded-xl border px-3 py-2 flex items-center justify-between gap-2 text-[12px]"
                  style={{
                    background: 'var(--desk-bg-control)',
                    borderColor: 'var(--desk-separator)',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Archive
                      size={13}
                      style={{ color: 'var(--desk-text-secondary)' }}
                      className="shrink-0"
                    />
                    <span className="truncate">
                      {l('已归档会话（只读预览）', 'Archived session (read-only preview)')}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRestoreSession(activeSession)}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable inline-flex items-center gap-1 shrink-0"
                  >
                    <ArchiveRestore size={12} />
                    <span>{l('恢复此会话', 'Restore Session')}</span>
                  </button>
                </div>
              )}
              {inlineNotice && (
                <div
                  className="mb-1.5 px-3 py-1.5 rounded-lg text-[11.5px]"
                  style={{
                    background: 'var(--desk-accent-soft)',
                    color: 'var(--desk-text-primary)',
                    border: '1px solid var(--desk-separator)',
                  }}
                >
                  {inlineNotice}
                </div>
              )}
              <div
                ref={composerBoxRef}
                onDragEnter={(e) => {
                  if (isCurrentSessionReadOnly) return
                  if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
                  e.preventDefault()
                  dragDepthRef.current += 1
                  setComposerDragOver(true)
                }}
                onDragOver={(e) => {
                  if (isCurrentSessionReadOnly) return
                  if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
                  e.preventDefault()
                  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
                  if (!composerDragOver) setComposerDragOver(true)
                }}
                onDragLeave={() => {
                  dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
                  if (dragDepthRef.current === 0) setComposerDragOver(false)
                }}
                onDrop={(e) => {
                  if (isCurrentSessionReadOnly) return
                  dragDepthRef.current = 0
                  setComposerDragOver(false)
                  const files = Array.from(e.dataTransfer?.files ?? []).filter((f) =>
                    Boolean(inferImageMimeType(f.name || '', f.type))
                  )
                  if (files.length === 0) return
                  e.preventDefault()
                  void ingestImageFiles(files)
                }}
                className="relative rounded-xl border transition-colors"
                style={{
                  background: 'var(--desk-bg-control)',
                  borderColor:
                    composerDragOver ||
                    composerFocused ||
                    modelPickerOpen ||
                    (hasReasoningOptions && reasoningPopoverOpen) ||
                    policyPopoverOpen ||
                    slashMenuOpen ||
                    fileMentionMenuOpen
                      ? 'var(--desk-border-active)'
                      : 'var(--desk-separator)',
                  borderStyle: composerDragOver ? 'dashed' : 'solid',
                }}
              >
              {composerDragOver && (
                <div
                  className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl text-[12px] font-medium"
                  style={{
                    background: 'var(--desk-accent-soft)',
                    color: 'var(--desk-accent)',
                  }}
                >
                  {l('释放以添加图片', 'Drop images to attach')}
                </div>
              )}
              {showComposerShortcutHint && (
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    focusComposerInput()
                  }}
                  aria-label={l('按 Ctrl+L 快速聚焦输入框', 'Press Ctrl+L to focus input')}
                  title={l('按 Ctrl+L 快速聚焦输入框', 'Press Ctrl+L to focus input')}
                  data-composer-shortcut-hint="ctrl-l"
                  className="absolute top-2.5 right-3 z-10 inline-flex items-center px-1.5 py-0.5 rounded-md border font-mono text-[10.5px] leading-none select-none cursor-pointer transition-opacity opacity-70 hover:opacity-100"
                  style={{
                    background: 'var(--desk-bg-surface)',
                    borderColor: 'var(--desk-separator)',
                    color: 'var(--desk-text-secondary)',
                  }}
                >
                  Ctrl+L
                </button>
              )}
              <ComposerFileMentionMenu
                open={fileMentionMenuOpen}
                query={fileMentionQueryText}
                entries={visibleFileSuggestions}
                activeIndex={fileMentionActiveIdx}
                loading={effectiveFileSuggestLoading}
                error={fileSuggestIsStale ? null : fileSuggestError}
                rootPath={fileSuggestRootPath || fileSearchCwd}
                isWorkspaceScoped={Boolean(fileSearchCwd)}
                workspaceName={activeWorkspace?.name}
                onHoverIndex={setFileMentionActiveIdx}
                onSelectEntry={handleSelectFileMention}
                onBrowseLocalFiles={() => void handleBrowseLocalFiles()}
                onRetry={() => setFileSuggestRetryTick((t) => t + 1)}
              />

              {slashMenuOpen && (
                <div
                  role="listbox"
                  aria-label={l('斜杠命令补全', 'Slash command suggestions')}
                  className="absolute bottom-full left-0 right-0 mb-2 max-h-60 overflow-y-auto rounded-xl p-1.5 flex flex-col gap-0.5 desk-popover"
                  style={{
                    zIndex: 65,
                  }}
                >
                  {filteredSlashCommands.map((cmd, idx) => {
                    const active = idx === slashActiveIdx
                    return (
                      <button
                        key={`${cmd.source}-${cmd.name}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseEnter={() => setSlashActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          handleApplySlashCommand(cmd)
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-3 text-left cursor-pointer"
                        style={{
                          background: active ? 'var(--desk-accent-soft)' : 'transparent',
                        }}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-[12px] font-semibold shrink-0">
                            /{cmd.name}
                          </span>
                          {cmd.argumentHint && (
                            <span
                              className="font-mono text-[10.5px] opacity-65 shrink-0"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            >
                              {cmd.argumentHint}
                            </span>
                          )}
                          <span
                            className="text-[11px] truncate"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          >
                            {getSlashCommandDescription(cmd, locale)}
                          </span>
                        </div>
                        <span className="desk-chip shrink-0 text-[9.5px]">
                          {cmd.source === 'client'
                            ? l('内置', 'Built-in')
                            : cmd.kind === 'skill'
                              ? l('技能', 'Skill')
                              : 'ACP'}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}

              {pendingImages.length > 0 && (
                <div
                  data-composer-image-strip="true"
                  className="flex items-center gap-2 px-3 pt-2.5 pb-1 overflow-x-auto"
                >
                  {pendingImages.map((img) => (
                    <div
                      key={img.id}
                      data-composer-image-id={img.id}
                      className="relative group shrink-0 rounded-lg overflow-hidden border"
                      style={{
                        width: 56,
                        height: 56,
                        borderColor: 'var(--desk-border)',
                        background: 'var(--desk-bg-surface)',
                      }}
                      title={`${img.name} (${formatImageByteSize(img.sizeBytes)})`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setLightboxImage({
                            url: img.dataUrl,
                            name: img.name,
                            width: img.width,
                            height: img.height,
                          })
                        }
                        className="w-full h-full block cursor-zoom-in"
                      >
                        <img
                          src={img.dataUrl}
                          alt={img.name}
                          className="w-full h-full object-cover"
                        />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemovePendingImage(img.id)}
                        title={l('移除图片', 'Remove image')}
                        aria-label={l('移除图片', 'Remove image')}
                        className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full flex items-center justify-center cursor-pointer transition-opacity opacity-85 hover:opacity-100"
                        style={{
                          background: 'var(--desk-bg-overlay)',
                          color: 'var(--desk-text-primary)',
                          border: '1px solid var(--desk-border)',
                        }}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <ComposerMentionChips
                tokens={parsedFileMentions}
                disabled={isCurrentSessionReadOnly}
                onRemove={handleRemoveFileMentionChip}
              />

              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => {
                  setDraftInput(e.target.value)
                  setCursorPos(e.target.selectionStart ?? e.target.value.length)
                  setSlashDismissed(false)
                  setFileMentionDismissed(false)
                }}
                onSelect={(e) => {
                  const val = e.currentTarget.value
                  if (val.includes('@') || val.trimStart().startsWith('/')) {
                    const nextPos = e.currentTarget.selectionStart ?? val.length
                    setCursorPos((prev) => (prev === nextPos ? prev : nextPos))
                  }
                }}
                onClick={(e) => {
                  const val = e.currentTarget.value
                  if (val.includes('@') || val.trimStart().startsWith('/')) {
                    const nextPos = e.currentTarget.selectionStart ?? val.length
                    setCursorPos((prev) => (prev === nextPos ? prev : nextPos))
                  }
                }}
                onKeyUp={(e) => {
                  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                    const val = e.currentTarget.value
                    if (val.includes('@') || val.trimStart().startsWith('/')) {
                      const nextPos = e.currentTarget.selectionStart ?? val.length
                      setCursorPos((prev) => (prev === nextPos ? prev : nextPos))
                    }
                  }
                }}
                onPaste={(e) => {
                  if (isCurrentSessionReadOnly) return
                  const files = extractClipboardImageFiles(e.clipboardData)
                  if (files.length === 0) return
                  const plainText = e.clipboardData?.getData('text/plain') ?? ''
                  if (!plainText) {
                    e.preventDefault()
                  }
                  void ingestImageFiles(files)
                }}
                onFocus={() => {
                  setComposerFocused(true)
                }}
                onBlur={() => {
                  setComposerFocused(false)
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) {
                    return
                  }
                  if (fileMentionMenuOpen) {
                    const action = resolveFileMentionKeyAction({
                      menuOpen: fileMentionMenuOpen,
                      query: fileMentionQueryText,
                      cwd: fileSearchCwd,
                      resolvedQuery: fileSuggestResolved?.query ?? null,
                      resolvedCwd: fileSuggestResolved?.cwd ?? null,
                      loading: fileSuggestLoading,
                      entries: visibleFileSuggestions,
                      activeIndex: fileMentionActiveIdx,
                      key: e.key,
                      shiftKey: e.shiftKey,
                      ctrlKey: e.ctrlKey,
                      metaKey: e.metaKey,
                      altKey: e.altKey,
                    })
                    if (action.type === 'dismiss') {
                      e.preventDefault()
                      setFileMentionDismissed(true)
                      return
                    }
                    if (action.type === 'prevent-only') {
                      e.preventDefault()
                      return
                    }
                    if (action.type === 'move') {
                      e.preventDefault()
                      setFileMentionActiveIdx(action.nextIndex)
                      return
                    }
                    if (action.type === 'select') {
                      e.preventDefault()
                      handleSelectFileMention(action.entry)
                      return
                    }
                  }
                  if (slashMenuOpen) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      setSlashActiveIdx((i) => (i + 1) % filteredSlashCommands.length)
                      return
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      setSlashActiveIdx((i) => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length)
                      return
                    }
                    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                      e.preventDefault()
                      const picked = filteredSlashCommands[slashActiveIdx]
                      if (picked) handleApplySlashCommand(picked)
                      return
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setSlashDismissed(true)
                      return
                    }
                    if (e.key === 'Enter' && !e.shiftKey) {
                      const direct = resolveDirectClientSlashCommand(input)
                      const picked = filteredSlashCommands[slashActiveIdx]
                      if (!direct && picked) {
                        e.preventDefault()
                        handleApplySlashCommand(picked)
                        return
                      }
                    }
                  }
                  if (
                    !slashMenuOpen &&
                    !fileMentionMenuOpen &&
                    e.key === 'Tab' &&
                    e.shiftKey &&
                    !e.ctrlKey &&
                    !e.metaKey &&
                    !e.altKey &&
                    canCycleMode &&
                    !isCurrentSessionReadOnly
                  ) {
                    e.preventDefault()
                    if (e.repeat) return
                    if (useAcpModes) {
                      const nextId = resolveNextModeId(activeAcpModes, effectiveAcpModeId)
                      if (nextId) void applyAcpModeSelection(nextId, { announce: true })
                    } else {
                      const currentPolicy = agentConfig?.approvalPolicy ?? 'balanced'
                      const nextPolicy = resolveNextModeId(
                        policyOptions,
                        currentPolicy
                      ) as AgentApprovalPolicy | null
                      if (nextPolicy) {
                        const nextLabel =
                          policyOptions.find((p) => p.id === nextPolicy)?.label ?? nextPolicy
                        void rpc
                          .invoke<AgentConfig>('agent.updateConfig', {
                            approvalPolicy: nextPolicy,
                          })
                          .then((cfg) => {
                            if (cfg) setAgentConfig(cfg)
                            showNotice(
                              l(
                                '已切换工具审批策略为：{label}',
                                'Tool approval policy set to: {label}',
                                { label: nextLabel }
                              )
                            )
                          })
                          .catch((err) => {
                            showNotice(err instanceof Error ? err.message : String(err))
                          })
                      }
                    }
                    return
                  }
                  if (!slashMenuOpen && !fileMentionMenuOpen && e.key === 'ArrowUp' && input === '') {
                    const lastUser = [...(activeSessionRef.current?.messages ?? [])]
                      .reverse()
                      .find((m) => m.role === 'user' && m.content.trim())
                    if (lastUser) {
                      e.preventDefault()
                      setDraftInput(lastUser.content)
                      setCursorPos(lastUser.content.length)
                      return
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    if (input.trim() || pendingImages.length > 0) void sendPrompt(input)
                  }
                }}
                rows={1}
                disabled={isCurrentSessionReadOnly}
                placeholder={
                  isCurrentSessionReadOnly
                    ? activeRouterForSession?.archived || isEmptyArchivedSubrouterView
                      ? l(
                          '该子路由已归档（只读预览），恢复子路由后可继续对话...',
                          'This subrouter is archived (read-only preview). Restore the subrouter to continue...'
                        )
                      : activeSession?.tabArchived && !activeSession?.archived
                        ? l(
                            '该 Agent 页签已归档（只读预览），恢复后可继续对话...',
                            'This Agent tab is archived (read-only preview). Restore to continue...'
                          )
                        : l(
                            '已归档会话（只读预览），恢复后可继续对话...',
                            'Archived session (read-only preview). Restore to continue...'
                          )
                    : l(
                        '输入指令，键入 @ 引用文件，或 / 查看可用命令...',
                        'Type a message, @ to mention files, or / for commands...'
                      )
                }
                className={`w-full bg-transparent border-0 outline-none resize-none leading-relaxed pl-4 pt-3.5 pb-1.5 ${
                  showComposerShortcutHint ? 'pr-16' : 'pr-4'
                } disabled:opacity-55 disabled:cursor-not-allowed`}
                style={{
                  fontSize: 'var(--desk-fs-lg)',
                  color: 'var(--desk-text-primary)',
                  height: `${COMPOSER_MIN_HEIGHT_PX}px`,
                  minHeight: `${COMPOSER_MIN_HEIGHT_PX}px`,
                  maxHeight: `${COMPOSER_MAX_HEIGHT_PX}px`,
                  overflowY: 'hidden',
                }}
              />

              <div className="flex items-center justify-between gap-2 px-3 pb-2.5 pt-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <ComposerModelPicker
                    rpc={rpc}
                    providers={providers}
                    acpRuntimes={acpRuntimeEntries}
                    value={composerTarget}
                    onChange={handleComposerTargetChange}
                    onModelsLoaded={handleModelsLoaded}
                    onOpenSettings={() => openAgentSettings('providers')}
                    onOpenChange={setModelPickerOpen}
                    disabled={isBusy}
                  />

                  {hasReasoningOptions && currentReasoningOption && (
                    <div ref={reasoningPopoverRef} className="relative shrink-0">
                      <button
                        type="button"
                        data-composer-reasoning-picker="true"
                        data-composer-reasoning-id={currentReasoningOption.id}
                        onClick={() => setReasoningPopoverOpen((v) => !v)}
                        title={currentReasoningOption.desc || l('思考强度', 'Reasoning effort')}
                        aria-label={l('切换思考强度：{label}', 'Reasoning effort: {label}', {
                          label: currentReasoningOption.label,
                        })}
                        aria-expanded={reasoningPopoverOpen}
                        className="h-8 px-2.5 rounded-full flex items-center gap-1.5 font-medium whitespace-nowrap cursor-pointer transition-colors"
                        style={{
                          background: reasoningPopoverOpen ? 'var(--desk-bg-hover)' : 'transparent',
                          color: 'var(--desk-text-secondary)',
                          fontSize: 'var(--desk-fs-md)',
                        }}
                        onMouseEnter={(e) => {
                          if (!reasoningPopoverOpen) {
                            e.currentTarget.style.background = 'var(--desk-bg-hover)'
                          }
                        }}
                        onMouseLeave={(e) => {
                          if (!reasoningPopoverOpen) {
                            e.currentTarget.style.background = 'transparent'
                          }
                        }}
                      >
                        <Brain size={16} className="w-4 h-4 shrink-0 opacity-80" />
                        <span>{currentReasoningOption.label}</span>
                        <ChevronDown size={14} className="w-3.5 h-3.5 shrink-0 opacity-70" />
                      </button>

                      {reasoningPopoverOpen && (
                        <div
                          className="absolute bottom-full left-0 mb-2 w-[16.5rem] rounded-xl p-1.5 flex flex-col gap-0.5 desk-popover"
                          style={{
                            zIndex: 60,
                          }}
                        >
                          <div
                            className="px-2 py-1 mb-0.5 flex items-center justify-between gap-2"
                            style={{ borderBottom: '1px solid var(--desk-separator)' }}
                          >
                            <span
                              className="font-medium truncate"
                              style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                            >
                              {l('思考强度', 'Reasoning Effort')}
                            </span>
                            <button
                              type="button"
                              data-refresh-reasoning="true"
                              disabled={refreshingDiscovery}
                              onClick={() => void handleRefreshActiveDiscovery()}
                              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                              title={
                                isAcpComposer
                                  ? l('刷新模型、模式与思考强度', 'Refresh models, modes & reasoning')
                                  : l('刷新模型与思考强度', 'Refresh models & reasoning')
                              }
                              aria-label={
                                isAcpComposer
                                  ? l('刷新模型、模式与思考强度', 'Refresh models, modes & reasoning')
                                  : l('刷新模型与思考强度', 'Refresh models & reasoning')
                              }
                            >
                              {refreshingDiscovery ? (
                                <Loader2 size={14} className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <RefreshCw size={14} className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                          {activeReasoningOptions.map((opt) => {
                            const selected = currentReasoningOption.id === opt.id
                            return (
                              <button
                                key={`reason-${opt.id}`}
                                type="button"
                                onClick={() => {
                                  setReasoningPopoverOpen(false)
                                  reasoningInitializedRef.current = true
                                  reasoningEffortRef.current = opt.id
                                  setReasoningEffort(opt.id)
                                  userChangedTargetForSessionRef.current = true
                                  if (activeSessionRef.current?.sessionKind === 'router') {
                                    userOverrodeSearchRoleRef.current = true
                                    persistRouterSessionTarget(composerTargetRef.current, {
                                      reasoningEffort: opt.id,
                                      explicitReasoningChange: true,
                                    })
                                    return
                                  }
                                  composerTargetChangeSeqRef.current += 1
                                  const searchBinding = isSearchRoleSession()
                                    ? agentConfig?.agents?.searchAgent
                                    : undefined
                                  if (searchBinding?.providerId) {
                                    void rpc
                                      .invoke<AgentConfig>('agent.updateConfig', {
                                        agents: {
                                          searchAgent: { ...searchBinding, reasoningEffort: opt.id },
                                        },
                                      })
                                      .then((cfg) => cfg && setAgentConfig(cfg))
                                  } else {
                                    const target = composerTargetRef.current
                                    persistComposerSelection({
                                      providerKind: target.providerKind,
                                      providerId: target.providerId,
                                      modelId: target.modelId,
                                      reasoningEffort: opt.id,
                                      ...(target.providerKind === 'acp' && acpModeIdRef.current
                                        ? { modeId: acpModeIdRef.current }
                                        : {}),
                                      ...(activeSessionIdRef.current
                                        ? { sessionId: activeSessionIdRef.current }
                                        : {}),
                                      updatedAt: Date.now(),
                                    })
                                  }
                                }}
                                className="w-full px-2.5 py-2 rounded-lg flex items-start gap-2 text-left cursor-pointer transition-colors"
                                style={{
                                  background: selected ? 'var(--desk-accent-soft)' : 'transparent',
                                }}
                                onMouseEnter={(e) => {
                                  if (!selected) {
                                    e.currentTarget.style.background = 'var(--desk-bg-hover)'
                                  }
                                }}
                                onMouseLeave={(e) => {
                                  if (!selected) {
                                    e.currentTarget.style.background = 'transparent'
                                  }
                                }}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="font-medium" style={{ fontSize: 'var(--desk-fs-md)' }}>
                                    {opt.label}
                                  </div>
                                  {opt.desc && (
                                    <div
                                      className="leading-snug"
                                      style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                                    >
                                      {opt.desc}
                                    </div>
                                  )}
                                </div>
                                {selected && (
                                  <Check
                                    size={16}
                                    className="w-4 h-4 shrink-0 mt-0.5"
                                    style={{ color: 'var(--desk-accent)' }}
                                  />
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {showModeControl && (
                    <div ref={policyPopoverRef} className="relative shrink-0">
                      {(() => {
                        const activeModeObj = useAcpModes
                          ? activeAcpModes.find((m) => m.id === effectiveAcpModeId)
                          : undefined
                        const activePolicyObj = policyOptions.find(
                          (p) => p.id === (agentConfig?.approvalPolicy ?? 'balanced')
                        )
                        const acpRuntimeLabel =
                          agentConfig?.externalRuntimes?.[composerTarget.providerId]?.label ||
                          composerTarget.providerId
                        const activeIcon: ProviderModeIcon = useAcpModes
                          ? (activeModeObj?.icon ?? 'Shield')
                          : (activePolicyObj?.icon ?? 'ShieldCheck')
                        const isUnattendedActive = Boolean(
                          useAcpModes &&
                            (activeModeObj?.isUnattended ||
                              activeModeObj?.colorTier === 'dangerous')
                        )
                        const buttonLabel = useAcpModes
                          ? (activeModeObj?.label ?? effectiveAcpModeId)
                          : (activePolicyObj?.label ?? l('平衡', 'Balanced'))
                        const baseTitle = useAcpModes
                          ? (activeModeObj?.desc ||
                            l('{name} 模式', '{name} mode', { name: acpRuntimeLabel }))
                          : (activePolicyObj?.desc ?? l('工具审批策略', 'Tool approval policy'))
                        const buttonTitle = canCycleMode
                          ? `${baseTitle} (Shift+Tab)`
                          : baseTitle
                        return (
                          <>
                            <button
                              type="button"
                              data-composer-mode-source={useAcpModes ? 'acp' : 'policy'}
                              data-composer-mode-id={
                                useAcpModes
                                  ? effectiveAcpModeId
                                  : (agentConfig?.approvalPolicy ?? 'balanced')
                              }
                              data-composer-mode-icon={activeIcon}
                              data-composer-mode-unattended={isUnattendedActive ? 'true' : 'false'}
                              onClick={() => setPolicyPopoverOpen((v) => !v)}
                              title={buttonTitle}
                              aria-label={
                                useAcpModes
                                  ? l('切换模式：{label}', 'Switch mode: {label}', {
                                      label: buttonLabel,
                                    })
                                  : l('切换工具审批策略', 'Switch tool approval policy')
                              }
                              aria-expanded={policyPopoverOpen}
                              className="h-8 px-2.5 rounded-full flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
                              style={{
                                background: isUnattendedActive
                                  ? COMPOSER_DANGER_BG
                                  : policyPopoverOpen
                                    ? 'var(--desk-bg-hover)'
                                    : 'transparent',
                                color: isUnattendedActive
                                  ? COMPOSER_DANGER_RED
                                  : 'var(--desk-text-secondary)',
                                border: isUnattendedActive
                                  ? `1px solid ${COMPOSER_DANGER_BORDER}`
                                  : '1px solid transparent',
                                fontSize: 'var(--desk-fs-md)',
                                fontWeight: isUnattendedActive ? 600 : 500,
                              }}
                              onMouseEnter={(e) => {
                                if (isUnattendedActive) {
                                  e.currentTarget.style.background = COMPOSER_DANGER_BG_HOVER
                                } else if (!policyPopoverOpen) {
                                  e.currentTarget.style.background = 'var(--desk-bg-hover)'
                                }
                              }}
                              onMouseLeave={(e) => {
                                if (isUnattendedActive) {
                                  e.currentTarget.style.background = COMPOSER_DANGER_BG
                                } else if (!policyPopoverOpen) {
                                  e.currentTarget.style.background = 'transparent'
                                }
                              }}
                            >
                              {renderModeIcon(
                                activeIcon,
                                16,
                                isUnattendedActive ? 'w-4 h-4 shrink-0' : 'w-4 h-4 shrink-0 opacity-80',
                                isUnattendedActive ? { color: COMPOSER_DANGER_RED } : undefined
                              )}
                              <span>{buttonLabel}</span>
                              <ChevronDown size={14} className="w-3.5 h-3.5 shrink-0 opacity-70" />
                            </button>

                            {policyPopoverOpen && (
                              <div
                                className="absolute bottom-full left-0 mb-2 w-[18.5rem] rounded-xl p-1.5 flex flex-col gap-0.5 desk-popover"
                                style={{
                                  zIndex: 60,
                                }}
                              >
                                {isAcpComposer && (
                                  <div
                                    className="px-2 py-1 mb-0.5 flex items-center justify-between gap-2"
                                    style={{ borderBottom: '1px solid var(--desk-separator)' }}
                                  >
                                    <span
                                      className="font-medium truncate"
                                      style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                                    >
                                      {l('{name} 模式', '{name} Modes', { name: acpRuntimeLabel })}
                                    </span>
                                    <button
                                      type="button"
                                      data-refresh-acp-modes="true"
                                      disabled={refreshingDiscovery}
                                      onClick={() => void handleRefreshActiveDiscovery()}
                                      className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                                      title={l('刷新模型与模式', 'Refresh models & modes')}
                                      aria-label={l('刷新模型与模式', 'Refresh models & modes')}
                                    >
                                      {refreshingDiscovery ? (
                                        <Loader2 size={14} className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <RefreshCw size={14} className="w-3.5 h-3.5" />
                                      )}
                                    </button>
                                  </div>
                                )}

                                {useAcpModes
                                  ? activeAcpModes.map((opt) => {
                                      const selected = effectiveAcpModeId === opt.id
                                      const isUnattended = Boolean(
                                        opt.isUnattended || opt.colorTier === 'dangerous'
                                      )
                                      return (
                                        <button
                                          key={`acp-mode-${opt.id}`}
                                          type="button"
                                          onClick={() => {
                                            setPolicyPopoverOpen(false)
                                            void applyAcpModeSelection(opt.id)
                                          }}
                                          className="w-full px-2.5 py-2 rounded-lg flex items-start gap-2 text-left cursor-pointer transition-colors"
                                          style={{
                                            background: selected
                                              ? isUnattended
                                                ? COMPOSER_DANGER_BG
                                                : 'var(--desk-accent-soft)'
                                              : 'transparent',
                                          }}
                                          onMouseEnter={(e) => {
                                            if (!selected) {
                                              e.currentTarget.style.background =
                                                'var(--desk-bg-hover)'
                                            }
                                          }}
                                          onMouseLeave={(e) => {
                                            if (!selected) {
                                              e.currentTarget.style.background = 'transparent'
                                            }
                                          }}
                                        >
                                          {renderModeIcon(
                                            opt.icon,
                                            16,
                                            'w-4 h-4 shrink-0 mt-0.5',
                                            isUnattended
                                              ? { color: COMPOSER_DANGER_RED }
                                              : { color: 'var(--desk-text-secondary)' }
                                          )}
                                          <div className="min-w-0 flex-1">
                                            <div
                                              className="font-medium flex items-center gap-1.5"
                                              style={
                                                isUnattended
                                                  ? { color: COMPOSER_DANGER_RED, fontSize: 'var(--desk-fs-md)' }
                                                  : { fontSize: 'var(--desk-fs-md)' }
                                              }
                                            >
                                              <span className="truncate">{opt.label}</span>
                                              {opt.isUnattended && (
                                                <span
                                                  className="desk-chip px-1.5 py-0 leading-4 shrink-0"
                                                  style={{
                                                    background: COMPOSER_DANGER_BG,
                                                    color: COMPOSER_DANGER_RED,
                                                    border: `1px solid ${COMPOSER_DANGER_BORDER}`,
                                                    fontSize: 'var(--desk-fs-xs)',
                                                  }}
                                                >
                                                  {l('免审批', 'Unattended')}
                                                </span>
                                              )}
                                            </div>
                                            {opt.desc && (
                                              <div
                                                className="leading-snug"
                                                style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                                              >
                                                {opt.desc}
                                              </div>
                                            )}
                                          </div>
                                          {selected && (
                                            <Check
                                              size={16}
                                              className="w-4 h-4 shrink-0 mt-0.5"
                                              style={{
                                                color: isUnattended
                                                  ? COMPOSER_DANGER_RED
                                                  : 'var(--desk-accent)',
                                              }}
                                            />
                                          )}
                                        </button>
                                      )
                                    })
                                  : policyOptions.map((opt) => {
                                      const selected =
                                        (agentConfig?.approvalPolicy ?? 'balanced') === opt.id
                                      return (
                                        <button
                                          key={opt.id}
                                          type="button"
                                          onClick={() => {
                                            setPolicyPopoverOpen(false)
                                            void rpc
                                              .invoke<AgentConfig>('agent.updateConfig', {
                                                approvalPolicy: opt.id,
                                              })
                                              .then((cfg) => cfg && setAgentConfig(cfg))
                                          }}
                                          className="w-full px-2.5 py-2 rounded-lg flex items-start gap-2 text-left cursor-pointer transition-colors"
                                          style={{
                                            background: selected
                                              ? 'var(--desk-accent-soft)'
                                              : 'transparent',
                                          }}
                                          onMouseEnter={(e) => {
                                            if (!selected) {
                                              e.currentTarget.style.background =
                                                'var(--desk-bg-hover)'
                                            }
                                          }}
                                          onMouseLeave={(e) => {
                                            if (!selected) {
                                              e.currentTarget.style.background = 'transparent'
                                            }
                                          }}
                                        >
                                          {renderModeIcon(opt.icon, 16, 'w-4 h-4 shrink-0 mt-0.5', {
                                            color: 'var(--desk-text-secondary)',
                                          })}
                                          <div className="min-w-0 flex-1">
                                            <div className="font-medium" style={{ fontSize: 'var(--desk-fs-md)' }}>
                                              {opt.label}
                                            </div>
                                            <div
                                              className="leading-snug"
                                              style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                                            >
                                              {opt.desc}
                                            </div>
                                          </div>
                                          {selected && (
                                            <Check
                                              size={16}
                                              className="w-4 h-4 shrink-0 mt-0.5"
                                              style={{ color: 'var(--desk-accent)' }}
                                            />
                                          )}
                                        </button>
                                      )
                                    })}
                              </div>
                            )}
                          </>
                        )
                      })()}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-composer-image-trigger="true"
                    disabled={isCurrentSessionReadOnly}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      void handlePickImages()
                    }}
                    className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                      pendingImages.length > 0
                        ? 'bg-[var(--desk-accent-soft)] text-[var(--desk-accent)] enabled:hover:bg-[var(--desk-bg-active)]'
                        : 'bg-transparent text-[var(--desk-text-secondary)] enabled:hover:bg-[var(--desk-bg-hover)] enabled:hover:text-[var(--desk-text-primary)]'
                    }`}
                    title={l('添加图片（粘贴 / 拖放 / 选择）', 'Attach images (paste / drop / pick)')}
                    aria-label={l('添加图片', 'Attach images')}
                  >
                    <ImagePlus size={16} className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    data-composer-at-trigger="true"
                    disabled={isCurrentSessionReadOnly}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      handleTriggerAtButton()
                    }}
                    className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                      fileMentionMenuOpen
                        ? 'bg-[var(--desk-accent-soft)] text-[var(--desk-accent)] enabled:hover:bg-[var(--desk-bg-active)]'
                        : 'bg-transparent text-[var(--desk-text-secondary)] enabled:hover:bg-[var(--desk-bg-hover)] enabled:hover:text-[var(--desk-text-primary)]'
                    }`}
                    title={l('引用文件 (@)', 'Mention file (@)')}
                    aria-label={l('引用文件 (@)', 'Mention file (@)')}
                  >
                    <AtSign size={16} className="w-4 h-4" />
                  </button>
                  {agentVoice.enabled && (
                    <VoiceWaveButton
                      variant="launcher"
                      sizeDip={32}
                      phase={agentVoice.visualPhase}
                      levelRef={agentVoice.levelRef}
                      elapsedSeconds={agentVoice.elapsedSeconds}
                      errorMessage={agentVoice.errorMessage}
                      disabled={isCurrentSessionReadOnly}
                      onClick={handleVoiceButtonClick}
                      onContextMenu={handleVoiceButtonContextMenu}
                    />
                  )}
                  <ContextWindowMeter
                    usage={sessionUsage}
                    remainingQuota={
                      composerTarget.providerId
                        ? (remainingQuotas?.items.find(
                            (i) =>
                              i.providerKey ===
                              `${composerTarget.providerKind}:${composerTarget.providerId}`
                          ) ?? null)
                        : null
                    }
                    loadingQuota={loadingQuotas}
                    onRefreshQuota={() => void handleRefreshRemainingQuota()}
                    onOpenUsageSettings={() => openAgentSettings('usage')}
                  />
                  {isBusy ? (
                  <>
                    {(input.trim().length > 0 || pendingImages.length > 0) && (
                      <button
                        type="button"
                        onClick={() => void sendPrompt(input, { queueMode: 'queue' })}
                        className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer desk-pressable"
                        style={{
                          background: 'var(--desk-accent)',
                          color: 'var(--desk-text-on-accent)',
                        }}
                        title={l('加入待发送队列 (Enter)', 'Add to queue (Enter)')}
                        aria-label={l('加入队列', 'Add to queue')}
                      >
                        <ListPlus size={16} className="w-4 h-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      data-composer-stop-run="true"
                      onClick={() => void handleCancelActiveRun()}
                      className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer desk-pressable"
                      style={{
                        background: COMPOSER_DANGER_RED,
                        color: 'var(--desk-text-on-danger)',
                      }}
                      title={l('停止生成', 'Stop generating')}
                      aria-label={l('停止生成', 'Stop generating')}
                    >
                      <Square size={12} className="w-3 h-3" fill="currentColor" />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void sendPrompt(input)}
                    disabled={(!input.trim() && pendingImages.length === 0) || isCurrentSessionReadOnly}
                    className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer desk-pressable transition-opacity disabled:opacity-35 disabled:cursor-default"
                    style={{
                      background: 'var(--desk-accent)',
                      color: 'var(--desk-text-on-accent)',
                    }}
                    title={l('发送 (Enter)', 'Send (Enter)')}
                    aria-label={l('发送', 'Send')}
                  >
                    <ArrowUp size={16} className="w-4 h-4" strokeWidth={2.2} />
                  </button>
                )}
                </div>
              </div>
            </div>
            <div
              className="flex items-center justify-between px-1 pt-1.5"
              style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-xs)' }}
            >
              <span>
                {l(
                  'Enter 发送 · Shift+Enter 换行 · Ctrl+N 新建会话 · Ctrl+Shift+A 新建页签 · Ctrl+Tab 切换会话 · Esc 收起',
                  'Enter Send · Shift+Enter Newline · Ctrl+N New Session · Ctrl+Shift+A New Tab · Ctrl+Tab Switch · Esc Hide'
                )}
              </span>
              <span>
                {composerTarget.providerKind === 'acp'
                  ? l('ACP 外部智能体', 'External ACP Agent')
                  : l('内置桌面智体', 'Built-in Desktop Agent')}
              </span>
            </div>
            </div>
          </div>
          </div>
          <SessionPaneWorkspace
            controller={paneState}
            rpc={rpc}
            sessionId={activeSessionId}
            workspaceRoot={activeWorkspace?.rootPath}
            containerWidth={paneBodyWidth}
            onCopyText={copyTextToClipboard}
            onPreviewImage={handleStreamPreviewImage}
            onOpenFile={handleChatOpenFile}
            onOpenCodeInPane={handleChatOpenCodeInPane}
          />
          </div>
        </section>
      </div>
      {memoryModalOpen && (
        <LongTermMemoryModal
          memories={memories}
          maxLines={MAX_MEMORY_LINES}
          saving={memoryModalSaving}
          error={memoryModalError}
          onCopyText={copyTextToClipboard}
          onSave={handleSaveMemories}
          onClose={closeMemoryModal}
        />
      )}
      {switcherState.open && switcherSessions.length > 0 && (
        <SessionSwitcherModal
          sessions={switcherSessions}
          selectedIndex={clampedSwitcherIndex}
          activeSessionId={activeSessionId}
          workspacesById={workspacesById}
          runningSessionIds={runningSessionIds}
          pendingApprovalSessionIds={pendingApprovalSessionIds}
          pendingQuestionSessionIds={pendingQuestionSessionIds}
          groupTabCountBySessionId={groupTabCountBySessionId}
          routersById={routersById}
          onHover={(idx) => {
            const target = switcherSessions[idx]
            if (!target) return
            const rawIdx = switcherStateRef.current.sessionIds.indexOf(target.id)
            if (rawIdx >= 0) {
              updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, rawIdx))
            }
          }}
          onSelect={(sessionId) => commitSessionSwitch(sessionId)}
          onCancel={cancelSessionSwitcher}
        />
      )}
      {lightboxImage && (
        <div
          data-image-lightbox="true"
          role="dialog"
          aria-modal="true"
          aria-label={lightboxImage.name}
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 flex items-center justify-center p-6 desk-scrim"
          style={{ zIndex: 1300 }}
        >
          <button
            type="button"
            onClick={() => setLightboxImage(null)}
            title={l('关闭预览 (Esc)', 'Close preview (Esc)')}
            aria-label={l('关闭预览', 'Close preview')}
            className="absolute top-4 right-4 w-9 h-9 rounded-full flex items-center justify-center cursor-pointer desk-popover"
          >
            <X size={16} />
          </button>
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-[90vw] max-h-[86vh] flex flex-col items-center gap-2"
          >
            <img
              src={lightboxImage.url}
              alt={lightboxImage.name}
              className="max-w-[90vw] max-h-[78vh] rounded-xl object-contain desk-modal"
            />
            <div className="text-[12px] px-3 py-1 rounded-full desk-popover">
              {lightboxImage.name}
              {lightboxImage.width && lightboxImage.height
                ? ` · ${lightboxImage.width}×${lightboxImage.height}`
                : ''}
            </div>
          </div>
        </div>
      )}
    </>
  )

  if (isHome) {
    return (
      <div className="relative w-full h-full flex flex-col overflow-hidden" style={{ color: 'var(--desk-text-primary)' }}>
        {panelBody}
      </div>
    )
  }

  return (
    <div
      className={`fixed inset-0 flex items-center justify-center p-5 ${motionClass(exiting, 'fade')}`}
      style={{ zIndex: 1050, pointerEvents: exiting ? 'none' : undefined }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        data-desk-panel
        className={`relative w-full ${
          !isHome && paneState.expanded && paneState.panes.length > 0
            ? 'max-w-[min(92vw,1440px)]'
            : 'max-w-[1060px]'
        } h-[min(calc(var(--desk-overlay-vh,100vh)_*_0.82),760px)] flex flex-col overflow-hidden desk-modal ${motionClass(exiting, 'pop')}`}
      >
        {panelBody}
      </div>
    </div>
  )
}
