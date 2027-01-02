import type { Context } from '@deepseek-ai/cordis'
import type {
  ActiveOverlayTarget,
  AcpTestResult,
  AddAgentToSessionOptions,
  AddAgentToSessionResult,
  AgentActiveRunSnapshot,
  AgentApprovalDecision,
  AgentApprovalPolicy,
  AgentApprovalRequest,
  AgentCommEnvelope,
  AgentConfig,
  AgentEvent,
  AgentFileSuggestionsRequest,
  AgentFileSuggestionsResponse,
  AgentMemoryEntry,
  AgentMessageProvenance,
  AgentOverlayContext,
  AgentPaneEvent,
  OverlayViewContext,
  AgentQuestionRequest,
  AgentQuestionResponse,
  AgentQueuedPromptItem,
  AgentRunStatus,
  AgentRuntimeInfo,
  AgentSessionActionsState,
  AgentSessionDetail,
  AgentSessionGroupSummary,
  AgentSessionMemorySnapshot,
  AgentSessionMessage,
  AgentSessionMeta,
  AgentSessionsUpdatedEvent,
  AgentSlashCommand,
  AgentStatusSummary,
  AgentToolSummary,
  AgentWorkspace,
  ArchiveAgentTabResult,
  CreateSessionGroupOptions,
  CreateSessionGroupResult,
  DeckConfig,
  DeckPhase,
  DeckState,
  DeleteSessionGroupResult,
  DesktopAttachStatus,
  DesktopInspectSnapshot,
  DesktopLayerMode,
  DisplayMetrics,
  DwindleConfig,
  DwindleSnapshot,
  EdgeDockPluginState,
  ForkSessionTurnResult,
  HorizontalSpanDip,
  ExplorerConfig,
  ExplorerDirListing,
  ExplorerDrivesResponse,
  ExplorerPreviewResult,
  ExternalMcpAccessPreset,
  ExternalMcpServerStatus,
  ExternalMcpTokenMeta,
  FocusBorderState,
  GetRemainingQuotasOptions,
  HyprDirection,
  LayoutMode,
  LlmChatStreamRequest,
  LlmChatStreamResult,
  LlmDiscoverModelsRequest,
  LlmMessage,
  LlmProviderConfig,
  LlmStreamCallbacks,
  McpServerHealth,
  MonitorsConfig,
  NotificationActionResult,
  NotificationCenterState,
  NotificationDisplayMode,
  NotificationNotifyInput,
  NotificationNotifyResult,
  DesktopNotification,
  PluginRect,
  ProviderModelsResponse,
  RecoverySnapshot,
  RegenerateSessionTurnResult,
  RemainingQuotasSnapshot,
  RemoteAdvertisedEndpoint,
  RemoteBridgeConfig,
  RemoteBridgeStatus,
  RemoteDeviceSummary,
  RemotePairingInviteSummary,
  RemotePermission,
  RemotePermissionPreset,
  ReplaceAgentTabResult,
  RestoreAgentTabResult,
  RestoreSubrouterOptions,
  RouterAgentConfig,
  RouterBuiltinPipelineSummary,
  RouterCommandInvocation,
  RouterCommandSource,
  RouterEvent,
  RouterExecuteCommandRequest,
  RouterExecuteCommandResult,
  RouterHookPoint,
  RouterHookRuntimeRecord,
  RouterHooksUpdatedEvent,
  RouterProgressUpdatedEvent,
  RouterSkillDetail,
  RouterSkillListOptions,
  RouterSkillMeta,
  RouterStatusBriefTone,
  RouterStatusSummary,
  RouterToolPolicy,
  RouterTrustLevel,
  RouterViewerDetail,
  RouterViewerOverview,
  SandboxEmitTriggerInput,
  SessionPaneAssetResult,
  SessionPaneCloseResult,
  SessionPaneDetail,
  SessionPaneGetOptions,
  SessionPaneImageMimeType,
  SessionPaneListResult,
  SessionPaneOpenFileInput,
  SessionPaneOpenInput,
  SessionPaneOpenResult,
  SessionPaneReadAssetOptions,
  SessionPaneReorderResult,
  SessionPaneRestoreResult,
  SessionPaneSummary,
  SessionUsageSummary,
  ShowDesktopScope,
  SimpleRect,
  SplitAxis,
  TaskbarMode,
  ThemeTokens,
  ToolRiskLevel,
  TriggerDetailBlock,
  TriggerEvent,
  TriggerInstanceConfig,
  TriggerInstanceStatus,
  TriggerProbeResult,
  TriggerProgressSnapshot,
  TriggerProviderSpec,
  UsageOverviewSnapshot,
  WindowManagerState,
  WindowRule,
  WindowSwitcherState,
} from '@superagent/shared'
import type { IpcGatewayService } from './services/ipc-gateway'
import type { ConfigPatchService } from './services/config-patch'
import type { PluginProtocolService } from './services/protocol'
import type { JitCompilerService } from './services/jit-compiler'
import type { SandboxHostService } from './services/sandbox-host'
import type { AltTabHookEvent, OSBridgeService } from './services/os-bridge'
import type { InspectHostService } from './services/inspect-host'
import type { LayoutStrategy } from './services/window-layout-manager'
import type { SwitcherNavDir } from './services/window-switcher'

export interface LlmServiceContract {
  chat(
    messages: LlmMessage[],
    options?: { temperature?: number; model?: string; providerId?: string; signal?: AbortSignal }
  ): Promise<string>
  chatStream(
    req: LlmChatStreamRequest,
    callbacks: LlmStreamCallbacks,
    signal?: AbortSignal
  ): Promise<LlmChatStreamResult>
  listProviders(): LlmProviderConfig[]
  getActiveProvider(): LlmProviderConfig | null
  setActiveProvider(id: string): Promise<LlmProviderConfig>
  upsertProvider(cfg: Omit<LlmProviderConfig, 'hasApiKey'>): Promise<LlmProviderConfig>
  deleteProvider(id: string): Promise<boolean>
  discoverModels(req: LlmDiscoverModelsRequest): Promise<ProviderModelsResponse>
  listProviderModels(providerId: string): Promise<ProviderModelsResponse>
  queryProviderQuota?(providerId: string): Promise<import('@superagent/shared').ProviderRemainingQuota | null>
}

export interface AgentToolContext {
  sessionId: string
  runId: string
  activeDisplayId?: string
  workspaceRootPath?: string
  signal: AbortSignal
  emitProgress: (message: string) => void
  callerKind?: 'worker' | 'router'
  routerId?: string
  traceId?: string
  correlationId?: string
  depth?: number
  visitedRouterIds?: string[]
  trustLevel?: RouterTrustLevel
}

export interface AgentToolApprovalContext {
  routerId?: string
  sessionId: string
  runId: string
  callerKind: 'worker' | 'router'
  trustLevel: RouterTrustLevel
}

export interface AgentTool<TInput = unknown, TOutput = unknown> {
  name: string
  source: 'builtin' | 'plugin' | 'mcp'
  description: string
  inputSchema: Record<string, unknown>
  risk: ToolRiskLevel
  visibility?: 'all' | 'worker' | 'router'
  /** 仅在 visibility === 'router' 时生效，默认 'all' */
  routerScope?: 'all' | 'top-level-only' | 'subrouter-only'
  /** 仅在 risk === 'mutate' 且 effectivePolicy !== 'strict' 且 trusted-user 上下文下免审批 */
  autoApproveWhenTrusted?:
    | boolean
    | ((args: unknown, approvalCtx: AgentToolApprovalContext) => boolean | Promise<boolean>)
  /** 仅在 `runtimeId` 为空或 `'builtin'` 时暴露，避免重复注入到外部 ACP 或 External MCP。 */
  builtinRuntimeOnly?: boolean
  timeoutMs?: number
  pluginId?: string
  serverId?: string
  execute(input: TInput, ctx: AgentToolContext): Promise<TOutput>
}

export interface AcpHttpMcpServerDeclaration {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

export interface AgentRuntimeAdapter {
  id: string
  label: string
  kind: 'builtin' | 'external'
  isAvailable(): Promise<{ ok: boolean; reason?: string }>
  sendTurn(
    req: {
      sessionId: string
      runId: string
      userMessageId?: string
      prompt: string
      model?: string
      reasoningEffort?: string
      modeId?: string
      disallowUnattendedMode?: boolean
      activeDisplayId?: string
      workspaceCwd?: string
      attachments?: import('@superagent/shared').AgentResolvedImageAttachment[]
      mcpServers?: AcpHttpMcpServerDeclaration[]
      mcpToolNames?: string[]
      resumeContextSummary?: string
      persistedAcpSessionId?: string
      persistedAcpSessionCwd?: string
      systemPrompt?: string
      turnSystemHint?: string
    },
    emit: (ev: AgentEvent) => void,
    signal: AbortSignal
  ): Promise<void>
  /** `modelId` 用于请求该模型上报的选项列表（例如思考级别）。 */
  listModels?(opts?: { refresh?: boolean; modelId?: string }): Promise<ProviderModelsResponse>
  setSessionMode?(
    sessionId: string,
    modeId: string
  ): Promise<{
    ok: boolean
    currentMode?: string
    modes?: import('@superagent/shared').ProviderModeOption[]
    autoApproveToolCallIds?: string[]
    error?: string
  }>
  listSlashCommands?(sessionId?: string): AgentSlashCommand[]
  queryQuota?(): Promise<import('@superagent/shared').ProviderRemainingQuota | null>
  cancel?(runId: string): Promise<void>
}

export interface InternalRouterRunSpec {
  routerId: string
  isSubrouter?: boolean
  parentRouterId?: string
  parentToolPolicy?: RouterToolPolicy
  useLiveToolPolicy?: boolean
  systemPrompt: string
  turnSystemHint?: string
  toolPolicy: RouterToolPolicy
  skillsEnabled?: boolean
  maxSteps: number
  approvalPolicy?: AgentApprovalPolicy
  trustLevel: RouterTrustLevel
  traceId: string
  correlationId?: string
  depth: number
  visitedRouterIds: string[]
  routerTargetOverridden?: boolean
}

export interface AgentSendMessageRequest {
  runId?: string
  sessionId?: string
  prompt: string
  runtimeId?: string
  providerId?: string
  model?: string
  reasoningEffort?: string
  modeId?: string
  role?: 'default' | 'search'
  activeDisplayId?: string
  workspaceId?: string
  attachments?: import('@superagent/shared').AgentAttachmentInput[]
  provenance?: AgentMessageProvenance
  busyPolicy?: 'queue' | 'reject' | 'interrupt'
  onApproval?: 'return-pending' | 'wait'
  trustLevel?: RouterTrustLevel
  traceId?: string
  correlationId?: string
  depth?: number
  visitedRouterIds?: string[]
  callerRouterId?: string
  parentRouterSessionId?: string
  internalRouterRun?: InternalRouterRunSpec
}

export interface AgentSendMessageResult {
  sessionId: string
  runId: string
  runtimeId: string
  queued?: boolean
  rejectedBusy?: boolean
  activeRunId?: string
  status?: 'waiting-approval'
  pendingApprovalId?: string
  pendingApprovalSummary?: string
}

export interface AgentSessionRunStatus {
  activeRunId?: string
  status: AgentRunStatus
  pendingApprovalId?: string
  pendingApprovalSummary?: string
  queueLength: number
}

export interface AgentServiceContract {
  sendMessage(req: AgentSendMessageRequest): Promise<AgentSendMessageResult>
  cancelRun(runId: string): Promise<boolean>
  /** 完整中止并回收指定会话的运行态（防后台 ACP 复活、清队列/审批/提问、等退出 5000ms 兜底），不修改 session.archived 且不删文件 */
  stopSessionRuntime(sessionId: string): Promise<void>
  respondApproval(approvalId: string, decision: AgentApprovalDecision): boolean
  getStatus(): AgentStatusSummary
  getSessionRunStatus(sessionId: string): AgentSessionRunStatus
  getActiveRunSnapshot(sessionId: string): AgentActiveRunSnapshot | null
  listSessionQueue(sessionId: string): AgentQueuedPromptItem[]
  cancelQueuedMessage(sessionId: string, runId: string): Promise<boolean>
  editQueuedMessage(sessionId: string, runId: string): Promise<AgentQueuedPromptItem | null>
  sendQueuedNow(sessionId: string, runId: string): Promise<boolean>
  listPendingApprovals(): AgentApprovalRequest[]
  listPendingQuestions(): AgentQuestionRequest[]
  respondQuestion(questionId: string, response: AgentQuestionResponse): boolean
  listSlashCommands(runtimeId?: string, sessionId?: string): AgentSlashCommand[]
  setSessionMode(
    sessionId: string | undefined,
    runtimeId: string,
    modeId: string
  ): Promise<{
    ok: boolean
    currentMode?: string
    modes?: import('@superagent/shared').ProviderModeOption[]
    error?: string
  }>
  compactSession(sessionId: string): Promise<{ ok: boolean; summarizedCount: number; message?: string }>
  getUsageOverview(): Promise<UsageOverviewSnapshot>
  getRemainingQuotas?(opts?: GetRemainingQuotasOptions): Promise<RemainingQuotasSnapshot>
  getSessionUsage(sessionId: string): Promise<SessionUsageSummary | null>
  resetUsage(scope?: 'all' | { sessionId: string } | { providerKey: string }): Promise<UsageOverviewSnapshot>
  getExternalMcpStatus(): ExternalMcpServerStatus
  listExternalMcpTokens(): Promise<ExternalMcpTokenMeta[]>
  createExternalMcpToken(input: {
    name: string
    preset: ExternalMcpAccessPreset
  }): Promise<{ token: string; record: ExternalMcpTokenMeta }>
  revokeExternalMcpToken(tokenId: string): Promise<boolean>
  listSessions(): Promise<AgentSessionMeta[]>
  getSession(sessionId: string): Promise<AgentSessionDetail | null>
  getSessionMeta?(sessionId: string): Promise<AgentSessionMeta | null>
  getSessionTimelineSlice?(
    sessionId: string,
    opts?: {
      beforeMessageId?: string
      limit?: number
      cursorLastMessageId?: string | null
    }
  ): Promise<{
    sessionMeta: AgentSessionMeta
    messages: AgentSessionMessage[]
    hasOlder: boolean
    nextBeforeMessageId: string | null
    latestMessageId: string | null
    cursorMatched: boolean
  } | null>
  createSession(opts?: {
    title?: string
    runtimeId?: string
    workspaceId?: string
    sessionKind?: 'worker' | 'router'
    routerId?: string
    parentRouterId?: string
    subagentId?: string
    subagentName?: string
    providerKind?: 'llm' | 'acp'
    providerId?: string
    modelId?: string
    reasoningEffort?: string
    modeId?: string
    tags?: string[]
  }): Promise<AgentSessionDetail>
  updateSessionTarget(
    sessionId: string,
    patch: {
      runtimeId: string
      providerKind?: 'llm' | 'acp'
      providerId?: string
      modelId?: string
      clearModelId?: boolean
      reasoningEffort?: string
      clearReasoningEffort?: boolean
      modeId?: string
      clearModeId?: boolean
      routerTargetOverridden?: boolean
    }
  ): Promise<AgentSessionMeta | null>
  renameSession(sessionId: string, title: string): Promise<AgentSessionMeta | null>
  pinSession(sessionId: string, pinned: boolean): Promise<AgentSessionMeta | null>
  archiveSession(sessionId: string, archived: boolean): Promise<AgentSessionMeta | null>
  setSessionUnread(sessionId: string, unread: boolean): Promise<AgentSessionMeta | null>
  deleteSession(sessionId: string): Promise<boolean>
  addAgentToSession(
    targetId: string,
    opts: AddAgentToSessionOptions
  ): Promise<AddAgentToSessionResult>
  createSessionGroup(opts: CreateSessionGroupOptions): Promise<CreateSessionGroupResult>
  getSessionGroupSummary(targetId: string): Promise<AgentSessionGroupSummary | null>
  updateSessionTab(
    sessionId: string,
    patch: { tabLabel: string }
  ): Promise<AgentSessionMeta | null>
  reorderSessionTabs(
    groupId: string,
    orderedSessionIds: string[]
  ): Promise<AgentSessionMeta[]>
  replaceAgentTab(
    sessionId: string,
    opts?: { forceCancel?: boolean }
  ): Promise<ReplaceAgentTabResult>
  archiveAgentTab(
    sessionId: string,
    opts?: { forceCancel?: boolean }
  ): Promise<ArchiveAgentTabResult>
  restoreAgentTab(sessionId: string): Promise<RestoreAgentTabResult>
  getSessionActionsState(sessionId: string): Promise<AgentSessionActionsState>
  forkSessionTurn(sessionId: string, userMessageId: string): Promise<ForkSessionTurnResult>
  regenerateSessionTurn(
    sessionId: string,
    userMessageId: string
  ): Promise<RegenerateSessionTurnResult>
  setFocusedSession(
    sessionId: string | null,
    opts?: { chatActive?: boolean; sourceId?: string }
  ): boolean
  markSessionRead(sessionId: string): Promise<AgentSessionMeta | null>
  renameSessionGroup(
    targetId: string,
    title: string
  ): Promise<AgentSessionGroupSummary | null>
  pinSessionGroup(
    targetId: string,
    pinned: boolean
  ): Promise<AgentSessionGroupSummary | null>
  moveSessionGroupToWorkspace(
    targetId: string,
    workspaceId: string | null
  ): Promise<AgentSessionGroupSummary | null>
  archiveSessionGroup(
    targetId: string,
    archived: boolean
  ): Promise<AgentSessionGroupSummary | null>
  deleteSessionGroup(targetId: string): Promise<DeleteSessionGroupResult>
  listWorkspaces(): Promise<AgentWorkspace[]>
  createWorkspace(input: {
    name: string
    rootPath?: string
    color?: string
    defaultRuntimeId?: string
    defaultModelId?: string
    tags?: string[]
    description?: string
    ownerRouterId?: string
  }): Promise<AgentWorkspace>
  updateWorkspace(
    id: string,
    patch: Partial<
      Pick<
        AgentWorkspace,
        | 'name'
        | 'rootPath'
        | 'color'
        | 'defaultRuntimeId'
        | 'defaultModelId'
        | 'collapsed'
        | 'sortOrder'
        | 'tags'
        | 'description'
        | 'ownerRouterId'
      >
    >
  ): Promise<AgentWorkspace | null>
  deleteWorkspace(id: string, opts?: { deleteSessions?: boolean }): Promise<boolean>
  moveSessionToWorkspace(sessionId: string, workspaceId: string | null): Promise<AgentSessionMeta | null>
  setSessionParentRouter(sessionId: string, routerId: string): Promise<boolean>
  pickDirectory(): Promise<string | null>
  pickFiles(
    defaultPath?: string,
    opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }
  ): Promise<string[]>
  pickImages(defaultPath?: string): Promise<import('@superagent/shared').AgentImageAttachmentInput[]>
  readImageAttachment(
    sessionId: string,
    attachmentId: string
  ): Promise<import('@superagent/shared').AgentImageAttachmentData | null>
  listSessionPanes(sessionId: string): Promise<SessionPaneListResult>
  openSessionPane(sessionId: string, input: SessionPaneOpenInput): Promise<SessionPaneOpenResult>
  openSessionFilePane(
    sessionId: string,
    input: SessionPaneOpenFileInput
  ): Promise<SessionPaneOpenResult>
  getSessionPane(
    sessionId: string,
    paneId: string,
    opts?: SessionPaneGetOptions
  ): Promise<SessionPaneDetail | null>
  readPaneAsset(
    sessionId: string,
    paneId: string,
    assetId: string,
    opts?: SessionPaneReadAssetOptions
  ): Promise<SessionPaneAssetResult>
  closeSessionPane(sessionId: string, paneId: string): Promise<SessionPaneCloseResult>
  closeAllSessionPanes(sessionId: string): Promise<SessionPaneCloseResult>
  restoreSessionPane(sessionId: string, paneId?: string): Promise<SessionPaneRestoreResult>
  reorderSessionPanes(
    sessionId: string,
    orderedPaneIds: string[]
  ): Promise<SessionPaneReorderResult>
  refreshSessionPane(sessionId: string, paneId: string): Promise<SessionPaneDetail | null>
  setSessionPanePinned(
    sessionId: string,
    paneId: string,
    pinned: boolean
  ): Promise<SessionPaneSummary | null>
  suggestFiles(req: AgentFileSuggestionsRequest): Promise<AgentFileSuggestionsResponse>
  listMemories(): Promise<AgentMemoryEntry[]>
  addMemory(text: string, tags?: string[], sourceSessionId?: string): Promise<AgentMemoryEntry>
  updateMemory(id: string, patch: { text?: string; tags?: string[] }): Promise<AgentMemoryEntry | null>
  deleteMemory(id: string): Promise<boolean>
  replaceMemories(
    lines: Array<{ text: string; tags?: string[] }>,
    opts?: {
      sourceSessionId?: string
      maxLines?: number
      baseSnapshot?: Record<string, number>
    }
  ): Promise<AgentMemoryEntry[]>
  updateSessionMemoryMeta(
    sessionId: string,
    patch: {
      injectedMemorySnapshot?: AgentSessionMemorySnapshot
      lastDistilledMessageId?: string
      lastDistilledAt?: number
    }
  ): Promise<boolean>
  listTools(): AgentToolSummary[]
  registerTool(tool: AgentTool): () => void
  listRuntimes(): Promise<AgentRuntimeInfo[]>
  registerRuntime(adapter: AgentRuntimeAdapter): () => void
  getMcpHealth(): McpServerHealth[]
  reloadMcpServers(): Promise<McpServerHealth[]>
  testAcpRuntime(runtimeId: string): Promise<AcpTestResult>
  listModelsForProvider(
    providerKind: 'llm' | 'acp',
    providerId: string,
    opts?: { refresh?: boolean; modelId?: string }
  ): Promise<ProviderModelsResponse>
  getConfig(): Promise<AgentConfig>
  updateConfig(patch: Partial<AgentConfig>): Promise<AgentConfig>
  emergencyStopAndCleanup(): Promise<void>
}

export interface WindowManagerServiceContract {
  getMode(): LayoutMode | string
  getState(): WindowManagerState
  getFocusBorder(): FocusBorderState
  setMode(mode: LayoutMode | string): Promise<WindowManagerState>
  relayout(reason?: string): WindowManagerState
  toggleFloating(hwnd: string): WindowManagerState
  toggleActiveFloating(): WindowManagerState
  moveFocus(dir: HyprDirection): string | null
  cycleWindowToBottom(displayId?: string): string | null
  swapWindow(dir: HyprDirection): boolean
  moveActiveWindowToDisplay(dir: 'l' | 'r'): boolean
  moveWindowToDisplay(hwnd: string, targetDisplayId: string): boolean
  toggleSplit(hwnd?: string): boolean
  resizeActive(delta: number, hwnd?: string): boolean
  minimizeActive(): boolean
  toggleMaximizeActive(): boolean
  activateWindow(
    hwnd: string,
    opts?: { joinTiling?: boolean; targetDisplayId?: string }
  ): boolean
  preselectSplit(axis: SplitAxis | null): WindowManagerState
  getTreeSnapshot(displayId?: string): DwindleSnapshot
  updateDwindleConfig(partial: Partial<DwindleConfig>): Promise<WindowManagerState>
  getDeckState(displayId?: string): DeckState
  getAllDeckStates(): DeckState[]
  deckNavigate(dir: 'l' | 'r', displayId?: string): DeckState
  deckExpandActive(displayId?: string): DeckState
  deckRestoreFromExpanded(displayId?: string): DeckState
  deckParkActive(displayId?: string): DeckState
  deckUnpark(hwnd?: string, displayId?: string): DeckState
  getParkedFocusState(): { displayId: string; hwnd: string } | null
  deckFocusParkedWindow(hwnd: string, displayId?: string): boolean
  deckToggleParkedFocus(displayId?: string): {
    focused: boolean
    displayId: string | null
    hwnd: string | null
  }
  deckStepParkedFocus(delta: number, displayId?: string): string | null
  deckBlurParkedFocus(restorePrev?: boolean): void
  hasAnyParkedWindows(): boolean
  getAllParkedHwnds(): string[]
  deckFocusHome(displayId?: string): DeckState
  deckReturnFromHome(options?: {
    displayId?: string
    phase?: 'router-viewer' | 'deck' | 'expanded' | 'desktop'
    hwnd?: string
    focusActive?: boolean
  }): { returned: boolean; phase: DeckPhase; state: DeckState }
  deckJumpToPage(hwnd: string, displayId?: string): DeckState
  deckToggleHome(displayId?: string): DeckState
  deckToggleDesktop(
    displayId?: string,
    options?: { scope?: ShowDesktopScope }
  ): { active: boolean; states: DeckState[] }
  updateDeckConfig(partial: Partial<DeckConfig>): Promise<DeckState>
  registerLayoutStrategy(strategy: LayoutStrategy): void
  unregisterLayoutStrategy(id: string): boolean
  listLayoutStrategies(): Array<{ id: string; label: string }>
  setWindowRules(rules: readonly WindowRule[]): WindowManagerState
  getWindowRules(): WindowRule[]
  getProcessGroupLeader(hwnd: string): string
  getProcessGroupFollowers(leaderHwnd: string): string[]
  suppressEventsFor(ms: number): void
  isSuppressingEvents(): boolean
  isForegroundDeferring(): boolean
  beginShowDesktop(
    minimizedHwnds?: readonly string[],
    options?: { scope?: ShowDesktopScope; displayId?: string }
  ): void
  endShowDesktop(restoredHwnds?: readonly string[]): void
  handleDisplayRemoved(displayId: string): void
  handleWinEvent(ev: AltTabHookEvent, options?: { skipDisplayActivity?: boolean }): void
  syncTilingHotkeys(): void
  clearTilingHotkeys(): void
  refreshFocusBorder(opts?: { skipIfNoTiling?: boolean }): void
  scheduleFocusBorderSettle(delayMs?: number): void
  startFocusBorderWatch(): void
  clearFocusBorderWatch(): void
  clearFocusBorderOverlay(): void
  setExternalDragActive(active: boolean): void
  suspend(): void
  dispose(): void
}

export interface WindowSwitcherServiceContract {
  openManual(): Promise<WindowSwitcherState | false>
  openSticky(shift?: boolean): Promise<WindowSwitcherState | false>
  onAltTab(shift: boolean): Promise<WindowSwitcherState | false>
  onNav(dir: SwitcherNavDir): WindowSwitcherState
  onAltRelease(): boolean
  confirm(): boolean
  select(hwnd: string): boolean
  hover(index: number): void
  closeSelectedWindow(): boolean
  closeWindow(hwnd: string): boolean
  cancel(opts?: { restoreFocus?: boolean }): void
  getState(): WindowSwitcherState
}

export interface HostRuntimeDeps {
  userdataDir: string
  repoRoot: string
  sharedRuntimeDir: string
  tier2WorkerPath?: string
  sandboxPreloadPath?: string
  nativeHookPath?: string
  nativeCorePath?: string
  nativeBackendMode?: import('@superagent/shared').NativeBackendMode
  nativeTransport?: import('@superagent/shared').NativeCoreTransport
  isSmokeTest?: boolean
  isLivenessTest?: boolean
  /** 显式禁用对宿主机真实 Win32 窗口/任务栏/AppBar 的修改操作（Vitest 单测环境默认自动禁用）。 */
  disableWin32Mutations?: boolean
  /** 在测试环境中显式放行真实 Win32 修改操作（默认 false）。 */
  allowWin32Mutations?: boolean
  isPanicActive?: () => boolean
  topbarHeight?: number
  hostVersion?: string
  sdkProtocolVersion?: number
  trustedPublicKeys?: Record<string, string>
  getDesktopWindow?: (displayId?: string) => Electron.BrowserWindow | null
  getTopbarWindow?: (displayId?: string) => Electron.BrowserWindow | null
  getOverlayWindow?: (displayId?: string) => Electron.BrowserWindow | null
  getAgentHomeWindow?: (displayId?: string) => Electron.BrowserWindow | null
  getAgentHomeHwnd?: (displayId?: string) => string | null
  getOverlayDockWindow?: () => Electron.BrowserWindow | null
  getWidgetWindowForPlugin?: (
    pluginId: string,
    displayId?: string
  ) => Electron.BrowserWindow | null
  getEdgeDockWindow?: (pluginId: string) => Electron.BrowserWindow | null
  onBeforeLayoutModeChange?: (
    prevMode: LayoutMode | string,
    nextMode: LayoutMode | string
  ) => Promise<void> | void
  onAfterLayoutModeChange?: (
    prevMode: LayoutMode | string,
    nextMode: LayoutMode | string
  ) => Promise<void> | void
  onModalPromptStateChanged?: (active: boolean) => void
  isDisplayShellReady?: () => boolean
  isTopbarVisibleOnDisplay?: (displayId?: string) => boolean
  raiseOverlayAboveEdgeDock?: (displayId?: string) => void
  syncAgentHomeForDeckState?: (state: DeckState, opts?: { skipFocusHome?: boolean }) => void
  enrichDeckState?: (state: DeckState) => DeckState
  focusAgentHome?: (displayId?: string) => void
  syncParkedWindowsForDisplay?: (
    displayId: string,
    parked: import('@superagent/shared').DeckParkedWindowInfo[],
    focusedHwnd: string | null
  ) => void
  focusParkedWindow?: (displayId: string, hwnd: string) => void
  getParkedPreviousFocus?: () => import('./services/window-layout-manager').ParkedPreviousFocus | null
  restoreParkedPreviousFocus?: (
    prev: import('./services/window-layout-manager').ParkedPreviousFocus
  ) => void
  pickDirectory?: () => Promise<string | null>
  pickFiles?: (
    defaultPath?: string,
    opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }
  ) => Promise<string[]>
  resizeImageForRemote?: (input: {
    buffer: Buffer
    mimeType: SessionPaneImageMimeType
    maxEdgePx: number
    maxBytes: number
  }) => Promise<{
    buffer: Buffer
    mimeType: SessionPaneImageMimeType
    width: number
    height: number
  } | null>
  getAllWindows?: () => Electron.BrowserWindow[]
  secretCipher?: SecretCipher
  openExternal?: (url: string) => Promise<boolean>
  registerVoiceEscapeShortcut?: (onEscape: () => void) => boolean
  unregisterVoiceEscapeShortcut?: () => void
  canDeliverToActiveAgentComposer?: () => boolean
  toggleOverlayView?: (
    view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null,
    targetOrContext?: string | OverlayViewContext,
    opts?: { focus?: boolean; restoreFocus?: boolean }
  ) => void
  clearOverlayReturnTarget?: () => void
  openRouterViewer?: (routerId?: string) => boolean
  getActiveOverlayView?: () => 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null
  toggleEditMode?: (displayId?: string) => void
  openRecovery?: (snapshot: RecoverySnapshot) => void
  getRecoverySnapshot?: () => RecoverySnapshot | null
  rebootHost?: () => Promise<void>
  exitPanicMode?: () => void
  getCurrentTheme?: () => ThemeTokens
  getOccupiedRects?: () => Array<{ id: string; rect: PluginRect }>
  getDesktopLayerMode?: () => DesktopLayerMode
  setDesktopLayerMode?: (mode: DesktopLayerMode) => Promise<DesktopAttachStatus>
  cycleDesktopLayer?: () => Promise<DesktopAttachStatus>
  getTaskbarMode?: () => TaskbarMode
  getWorkAreaPx?: (displayId?: string) => SimpleRect
  getPrimaryDisplayMetrics?: () => { bounds: SimpleRect; scaleFactor: number }
  listDisplays?: () => DisplayMetrics[]
  getOverlayPhysicalBounds?: (displayId?: string) => SimpleRect
  onSnapPreviewVisibility?: (active: boolean, displayId?: string) => void
  onFocusBorderVisibility?: (active: boolean, displayId?: string) => void
  notifyDisplayActivity?: (displayId: string, reason?: string) => void
  pinDesktopToBottom?: (displayId?: string) => void
  getDisplayById?: (displayId: string) => DisplayMetrics | null
  getDisplayMetrics?: (displayId?: string) => { bounds: SimpleRect; scaleFactor: number } | null
  getManagedDisplays?: () => DisplayMetrics[]
  getDesktopHwnds?: () => string[]
  resolveDesktopDisplayId?: (hwnd: string) => string | null
  getFocusedShellDisplayId?: () => string | null
  getActiveDisplayId?: (target?: ActiveOverlayTarget) => string | null
  getMonitorsConfig?: () => MonitorsConfig
  refreshTrayMenu?: () => void
  toggleTrayPopup?: (opts?: {
    anchor?: 'dock' | 'corner'
    openOnly?: boolean
  }) => Promise<{ ok: boolean; open: boolean }>
  closeTrayPopup?: () => void
  getOwnTrayIconDataUrl?: () => string | undefined
  popUpOwnTrayMenu?: () => boolean
  getEffectiveLocale?: () => import('@superagent/shared').SupportedLocale
  autoGrantPermissions?: boolean
  openExplorerDeck?: (targetPath?: string, displayId?: string) => boolean
  closeExplorerDeck?: (opts?: { immediate?: boolean; restoreFocus?: boolean }) => void
  toggleExplorerDeck?: (displayId?: string) => boolean
  notifyExplorerReady?: () => boolean
  isExplorerDeckOpen?: () => boolean
  isExplorerPluginEnabled?: () => boolean
  consumeExplorerPendingPath?: () => string | null
  registerExplorerPreviewFile?: (filePath: string, mimeType: string) => string
}

export interface FileExplorerServiceContract {
  toggle(displayId?: string): boolean
  open(targetPath?: string, displayId?: string): boolean
  close(opts?: { immediate?: boolean; restoreFocus?: boolean }): void
  notifyReady?(): boolean
  getState(opts?: { consumePending?: boolean }): {
    open: boolean
    config: ExplorerConfig
    pendingOpenPath?: string | null
  }
  rememberDir?(dirPath: string): Promise<void>
  updateConfig(partial: Partial<ExplorerConfig>): Promise<ExplorerConfig>
  listDrives(): Promise<ExplorerDrivesResponse>
  listDir(
    dirPath: string,
    opts?: { bypassCache?: boolean; showHidden?: boolean; maxEntries?: number }
  ): Promise<ExplorerDirListing>
  previewFile(filePath: string): Promise<ExplorerPreviewResult>
  openFile(targetPath: string): Promise<boolean>
  revealInSystem(targetPath: string): boolean
  mkdir(parentDir: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }>
  createFile(parentDir: string, name: string): Promise<{ ok: boolean; path?: string; error?: string }>
  rename(oldPath: string, newName: string): Promise<{ ok: boolean; path?: string; error?: string }>
  trash(targetPath: string): Promise<{ ok: boolean; error?: string }>
  setFileClipboard(
    effect: 'copy' | 'cut',
    paths: string[]
  ): Promise<{ ok: boolean; effect: 'copy' | 'cut' | 'none'; paths: string[] }>
  getFileClipboard(): Promise<{ effect: 'copy' | 'cut' | 'none'; paths: string[] }>
  pasteFiles(targetDir: string): Promise<{ ok: boolean; paths: string[]; error?: string }>
  openWith(targetPath: string): { ok: boolean; error?: string }
  openInTerminal(dirPath: string): Promise<{ ok: boolean; error?: string }>
  compressToZip(targetPaths: string[]): Promise<{ ok: boolean; path?: string; error?: string }>
  extractZip(zipPath: string): Promise<{ ok: boolean; path?: string; error?: string }>
  showProperties(targetPath: string): { ok: boolean; error?: string }
  showNativeContextMenu(opts: {
    kind: 'entry' | 'background'
    path: string
    screenX: number
    screenY: number
  }): Promise<{ ok: boolean; invoked: boolean; error?: string }>
  invalidateCache(dirPath?: string): void
}

export interface EdgeDockServiceContract {
  reconcile(): void
  list(): EdgeDockPluginState[]
  getState(pluginId: string): EdgeDockPluginState | null
  registerBuiltinSlot(spec: import('./services/edge-dock-manager').BuiltinEdgeDockSlotSpec): void
  unregisterBuiltinSlot(slotId: string): void
  setSuppressIdlePeek?(suppress: boolean): void
  updateBuiltinSlot(slotId: string, patch: import('./services/edge-dock-manager').BuiltinEdgeDockSlotPatch): boolean
  presentSlot(slotId: string, opts: import('./services/edge-dock-manager').EdgeDockPresentOptions): boolean
  prewarmSlot?(slotId: string): boolean
  setDynamicHeight(slotId: string, heightDip: number): boolean
  open(pluginId: string, opts?: { focus?: boolean }): boolean
  collapse(pluginId: string, opts?: { immediate?: boolean; forceUnpin?: boolean }): boolean
  setPinned(pluginId: string, pinned: boolean): boolean
  setAutoHidePaused(pluginId: string, paused: boolean): boolean
  setInputFocused(pluginId: string, focused: boolean): boolean
  setMousePassthrough(pluginId: string, ignore: boolean): boolean
  resetTransientLocks(pluginId: string): boolean
  pointerEnter(pluginId: string): boolean
  pointerLeave(pluginId: string): boolean
  handleOutsideClick(): boolean
  resyncClickCatcher(): void
  collapseAllUnpinned(opts?: { immediate?: boolean }): void
  syncFullscreenSuppression(): void
  raiseAboveTopbar(displayId?: string): void
  setExternalOccupiedSpans(displayId: string, spans: ReadonlyArray<HorizontalSpanDip>): void
  getWindow(pluginId: string): Electron.BrowserWindow | null
  getWindows(): Electron.BrowserWindow[]
  findRetainedPluginIdByWindow(win: Electron.BrowserWindow | null | undefined): string | null
  focusRetainedEntry(pluginId: string, opts?: { skipWebContentsFocus?: boolean }): boolean
  suspendForPanic(): void
  resumeFromPanic(): void
  dispose(): void
}

export interface NotificationCenterServiceContract {
  getState(): NotificationCenterState
  getStateForRemote?(): NotificationCenterState
  getDismissedWindowsNotifications?(): Record<string, number>
  markWindowsNotificationDismissed?(toastId: string, arrivalTimeMs: number): boolean
  syncWindowsNotifications?(items: readonly import('@superagent/shared').WindowsToastSnapshotItem[]): {
    activeCount: number
    gcRemovedCount: number
  }
  notify(input: NotificationNotifyInput): NotificationNotifyResult
  dismiss(id: string): boolean
  dismissAll(opts?: { includePersistent?: boolean; excludeWindows?: boolean }): { dismissedCount: number }
  clearHistory(): boolean
  setFolded(folded: boolean): NotificationCenterState
  setHoverPaused(paused: boolean): NotificationCenterState
  toggleDrawer(): NotificationCenterState
  openHistory(): NotificationCenterState
  listForRouter(
    routerId: string,
    opts?: { status?: 'active' | 'all'; displayMode?: NotificationDisplayMode; limit?: number }
  ): DesktopNotification[]
  dismissForRouter(
    routerId: string,
    opts: { notificationId?: string; dedupeKey?: string; all?: boolean }
  ): { ok: true; dismissedCount: number; dismissedIds: string[] }
  triggerAction(notificationId: string, actionId: string): Promise<NotificationActionResult>
  flushPersist(): Promise<void>
  dispose(): void
}

export interface TriggerEmitFn {
  (
    ev: Omit<TriggerEvent, 'eventId' | 'triggerId' | 'providerType' | 'source' | 'pluginId' | 'trustLevel' | 'traceId' | 'depth'> & {
      eventId?: string
      traceId?: string
      depth?: number
      trustLevel?: RouterTrustLevel
    }
  ): Promise<{ ok: boolean; eventId?: string; dropped?: boolean; reason?: string }>
}

export interface TriggerRuntimeHelpers {
  getState(): Promise<Record<string, unknown>>
  setState(next: Record<string, unknown>): Promise<void>
  resolveWorkspacePath(workspaceId: string): Promise<string | undefined>
  reportError(err: string): void
  reportProgress?(snapshot: TriggerProgressSnapshot): void
  isViewerActive?(): boolean
}

export interface TriggerProviderRuntime {
  spec: TriggerProviderSpec
  validateConfig?(config: Record<string, unknown>): { ok: true; data: Record<string, unknown> } | { ok: false; error: string }
  startInstance(
    instance: TriggerInstanceConfig,
    emit: TriggerEmitFn,
    helpers: TriggerRuntimeHelpers
  ): Promise<void>
  stopInstance(triggerId: string): Promise<void>
  probe?(instance: TriggerInstanceConfig): Promise<TriggerProbeResult>
  onViewerActiveChange?(instance: TriggerInstanceConfig, active: boolean): void
  getProgressSnapshot?(
    instance: TriggerInstanceConfig,
    helpers: TriggerRuntimeHelpers
  ): Promise<TriggerProgressSnapshot | null>
  fetchItemDetail?(
    instance: TriggerInstanceConfig,
    itemId: string,
    helpers: TriggerRuntimeHelpers
  ): Promise<TriggerDetailBlock[] | null>
  runProgressAction?(
    instance: TriggerInstanceConfig,
    itemId: string,
    actionId: string,
    payload: Record<string, unknown> | undefined,
    helpers: TriggerRuntimeHelpers
  ): Promise<{ ok: boolean; message?: string; snapshot?: TriggerProgressSnapshot }>
}

export interface RouterHostHookContext {
  point: RouterHookPoint
  event?: TriggerEvent
  trigger?: TriggerInstanceConfig
  router?: RouterAgentConfig
  candidateRouterIds?: string[]
  targetSessionId?: string
  prompt?: string
  envelope?: AgentCommEnvelope
  command?: RouterCommandInvocation
  resultText?: string
  error?: string
}

export type RouterHostHookResult =
  | void
  | 'continue'
  | 'drop'
  | 'block'
  | { patchEvent?: Partial<TriggerEvent> }
  | { overrideRouterIds?: string[] }
  | { patchPrompt?: string }
  | { patchCommandArg?: string }

export interface RouterHostHook {
  id: string
  point: RouterHookPoint
  priority?: number
  timeoutMs?: number
  label?: string
  description?: string
  pluginId?: string
  routerIds?: string[]
  commandNames?: string[]
  configurable?: boolean
  handler: (ctx: RouterHostHookContext) => Promise<RouterHostHookResult> | RouterHostHookResult
}

export interface AgentRouterServiceContract {
  listRouters(): Promise<RouterAgentConfig[]>
  getRouter(id: string): Promise<RouterAgentConfig | null>
  getRouterSync?(id: string): RouterAgentConfig | null
  getParentToolPolicySync?(routerId: string): RouterToolPolicy | undefined
  isRouterEffectivelyEnabledSync?(routerId: string): boolean
  createRouter(input: Partial<RouterAgentConfig> & { name: string }): Promise<RouterAgentConfig>
  updateRouter(id: string, patch: Partial<RouterAgentConfig>): Promise<RouterAgentConfig | null>
  deleteRouter(id: string): Promise<boolean>
  ensureSession(routerId: string): Promise<AgentSessionDetail | null>
  archiveSubrouter(
    routerId: string,
    opts?: { forceCancel?: boolean }
  ): Promise<{ ok: boolean; router?: RouterAgentConfig; errorCode?: string; error?: string }>
  restoreSubrouter(
    routerId: string,
    opts?: RestoreSubrouterOptions
  ): Promise<{ ok: boolean; router?: RouterAgentConfig; errorCode?: string; error?: string }>
  setStatusBrief(
    routerId: string,
    input: { text?: string; tone?: RouterStatusBriefTone; clear?: boolean }
  ): Promise<RouterAgentConfig | null>
  listRouterSessions(routerId: string, opts?: { limit?: number }): Promise<AgentSessionMeta[]>
  listTriggerProviders(): TriggerProviderSpec[]
  listTriggers(routerId?: string): Promise<Array<TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }>>
  listTriggersForPlugin(pluginId: string): Promise<TriggerInstanceConfig[]>
  createTrigger(input: Omit<TriggerInstanceConfig, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<TriggerInstanceConfig>
  updateTrigger(id: string, patch: Partial<TriggerInstanceConfig>): Promise<TriggerInstanceConfig | null>
  toggleTrigger(id: string, enabled: boolean): Promise<TriggerInstanceConfig | null>
  deleteTrigger(id: string): Promise<boolean>
  probeTrigger(id: string, opts?: { dryRun?: boolean }): Promise<TriggerProbeResult>
  listDispatches(opts?: { routerId?: string; limit?: number }): Promise<AgentCommEnvelope[]>
  getStatus(): Promise<RouterStatusSummary>
  getViewerOverview(): Promise<RouterViewerOverview>
  getViewerDetail(routerId: string): Promise<RouterViewerDetail | null>
  listManagedWorkspaceIdsByRouter?(workspaces?: AgentWorkspace[]): Promise<Record<string, string[]>>
  setViewerActive(active: boolean, routerId?: string): { ok: true; expiresAt?: number }
  refreshTriggerProgress(triggerId: string): Promise<TriggerProgressSnapshot | null>
  fetchTriggerItemDetail(triggerId: string, itemId: string): Promise<TriggerDetailBlock[] | null>
  runTriggerProgressAction(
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
  }>
  listHooks(routerId?: string): Promise<{ builtin?: RouterBuiltinPipelineSummary; hooks: RouterHookRuntimeRecord[] }>
  setHookEnabled(hookId: string, enabled: boolean): Promise<{ ok: boolean; error?: string }>
  listSkills(routerId?: string, opts?: RouterSkillListOptions): Promise<RouterSkillMeta[]>
  readSkill(
    skillId: string,
    routerId?: string
  ): Promise<{ ok: true; skill: RouterSkillDetail } | { ok: false; code: string; message: string }>
  reloadSkills(): Promise<{ count: number; userCount: number }>
  dispatchFromSearch(routerId: string, req: AgentSendMessageRequest): Promise<AgentSendMessageResult>
  dispatchToRouterSession(routerId: string, sessionId: string, req: AgentSendMessageRequest): Promise<AgentSendMessageResult>
  dispatchFromNotification(
    routerId: string,
    input: {
      prompt: string
      notificationId?: string
      trustLevel?: RouterTrustLevel
      title?: string
      actionLabel?: string
    }
  ): Promise<{ sessionId: string; runId?: string; queued?: boolean }>
  executeCommand(req: RouterExecuteCommandRequest): Promise<RouterExecuteCommandResult>
  resetRouterSession(
    routerId: string,
    opts?: { previousSessionId?: string; command?: 'new' | 'clear'; source?: RouterCommandSource }
  ): Promise<AgentSessionDetail>
  restoreRouterSession(sessionId: string): Promise<AgentSessionDetail | null>
  registerHook(hook: RouterHostHook): () => void
  registerTriggerProvider(runtime: TriggerProviderRuntime): () => void
  ingestPluginTriggerEvent(
    pluginId: string,
    payload: SandboxEmitTriggerInput
  ): Promise<{ ok: boolean; eventId?: string; dropped?: boolean; error?: string }>
  ingestPluginTriggerProgress(
    pluginId: string,
    triggerId: string,
    snapshot: unknown
  ): Promise<{ ok: boolean; error?: string }>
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
  }): Promise<{ ok: boolean; messageId?: string; error?: string }>
  emergencyStop(): Promise<void>
}

export interface RemoteBridgeServiceContract {
  getConfig(): Promise<RemoteBridgeConfig>
  getStatus(): Promise<RemoteBridgeStatus>
  updateConfig(patch: Partial<RemoteBridgeConfig>): Promise<RemoteBridgeStatus>
  createPairingInvite(input?: {
    preset?: RemotePermissionPreset
    permissions?: RemotePermission[]
    ttlSec?: number
  }): Promise<RemotePairingInviteSummary>
  cancelPairingInvite(inviteId: string): boolean
  listDevices(): Promise<RemoteDeviceSummary[]>
  updateDevicePermissions(
    deviceId: string,
    permissions: RemotePermission[]
  ): Promise<RemoteDeviceSummary | null>
  revokeDevice(deviceId: string): Promise<boolean>
  rotateRelayRoute(): Promise<RemoteBridgeStatus>
  listAdvertisedEndpoints(): RemoteAdvertisedEndpoint[]
  emergencyStop(): Promise<void>
}

export interface NativeSystemServiceContract {
  getConfig(): import('@superagent/shared').NativeSystemConfig
  updateConfig(
    patch: Partial<import('@superagent/shared').NativeSystemConfig>
  ): Promise<import('@superagent/shared').NativeSystemConfig>
  dismissWindowsNotification(toastId: string, arrivalTimeMs?: number): Promise<{ ok: boolean; error?: string }>
  dispose(): void
}

export interface SecretCipher {
  isAvailable(): boolean
  encrypt(plaintext: string): Buffer
  decrypt(ciphertext: Buffer): string
}

export interface SecretStoreServiceContract {
  isAvailable(): boolean
  has(key: string): Promise<boolean>
  get(key: string): Promise<string | null>
  set(key: string, plaintext: string): Promise<void>
  delete(key: string): Promise<boolean>
  listKeys(): Promise<string[]>
}

export interface VoiceServiceContract {
  getState(): Promise<import('@superagent/shared').VoiceStateSnapshot>
  getConfig(): Promise<import('@superagent/shared').VoiceConfig>
  updateConfig(
    patch: import('@superagent/shared').VoiceConfigPatch
  ): Promise<import('@superagent/shared').VoiceConfig>
  setApiKey(apiKey: string): Promise<import('@superagent/shared').VoiceStateSnapshot>
  clearApiKey(): Promise<import('@superagent/shared').VoiceStateSnapshot>
  beginSession(
    req: import('@superagent/shared').VoiceBeginSessionRequest
  ): Promise<import('@superagent/shared').VoiceBeginSessionResult>
  reportSessionState(report: import('@superagent/shared').VoiceSessionReport): boolean
  transcribe(
    req: import('@superagent/shared').VoiceTranscribeRequest
  ): Promise<import('@superagent/shared').VoiceTranscribeResult>
  cancelSession(sessionId: string): boolean
  deliverTranscript(
    req: import('@superagent/shared').VoiceDeliverRequest
  ): Promise<import('@superagent/shared').VoiceDeliverResult>
  accountStartSignIn?(): Promise<import('@superagent/shared').DeepSeekAccountState>
  accountCancelSignIn?(attemptId: string): Promise<import('@superagent/shared').DeepSeekAccountState>
  accountSignOut?(): Promise<import('@superagent/shared').DeepSeekAccountState>
  accountRefreshProfile?(): Promise<import('@superagent/shared').DeepSeekAccountState>
  forceCancelAll(): void
  dispose(): void
}

export interface WidgetWindowServiceContract {
  list(): import('@superagent/shared').WidgetWindowRuntimeInfo[]
  getWindowForPlugin(pluginId: string, displayId?: string): Electron.BrowserWindow | null
  getWindows(): Electron.BrowserWindow[]
  getDisplayIdForWindow(win: Electron.BrowserWindow | null | undefined): string | null
  activate(
    config: import('@superagent/shared').SmartOverlayConfig
  ): Promise<import('@superagent/shared').WidgetWindowRuntimeInfo[]>
  setConfig(
    config: import('@superagent/shared').SmartOverlayConfig
  ): Promise<import('@superagent/shared').WidgetWindowRuntimeInfo[]>
  deactivate(): void
  suspendForPanic(): void
  applyTheme(): void
  reconcileDisplays(): Promise<void>
  reconcile(): Promise<import('@superagent/shared').WidgetWindowRuntimeInfo[]>
  setPinned(
    nodeId: string,
    pinned: boolean
  ): Promise<import('./services/widget-window-manager').WidgetWindowMutationResult>
  setVisible(
    nodeId: string,
    visible: boolean
  ): Promise<import('./services/widget-window-manager').WidgetWindowMutationResult>
  setAllVisible(
    visible: boolean
  ): Promise<import('./services/widget-window-manager').WidgetWindowMutationResult>
  previewBounds(nodeId: string, rect: SimpleRect): SimpleRect | null
  updateBounds(
    nodeId: string,
    rect: SimpleRect,
    opts?: { persist?: boolean }
  ): Promise<import('./services/widget-window-manager').WidgetWindowMutationResult>
  resetPosition(
    nodeId: string
  ): Promise<import('./services/widget-window-manager').WidgetWindowMutationResult>
  createForPlugin(
    pluginId: string
  ): Promise<import('./services/widget-window-manager').WidgetWindowMutationResult>
  dispose(): void
}

export const HOST_RUNTIME_DEPS_SERVICE = 'hostDeps'

declare module '@deepseek-ai/cordis' {
  interface Context {
    hostDeps: HostRuntimeDeps
    gateway: IpcGatewayService
    configPatch: ConfigPatchService
    secrets: SecretStoreServiceContract
    protocol: PluginProtocolService
    jitCompiler: JitCompilerService
    sandboxHost: SandboxHostService
    osBridge: OSBridgeService
    inspectHost: InspectHostService
    edgeDock: EdgeDockServiceContract
    widgetWindows: WidgetWindowServiceContract
    notifications: NotificationCenterServiceContract
    nativeSystem: NativeSystemServiceContract
    llm: LlmServiceContract
    agent: AgentServiceContract
    agentRouter: AgentRouterServiceContract
    remoteBridge: RemoteBridgeServiceContract
    voice: VoiceServiceContract
    wm: WindowManagerServiceContract
    switcher: WindowSwitcherServiceContract
    explorer: FileExplorerServiceContract
  }

  interface Events {
    'config:patch-changed': (patch: unknown) => void
    'scene:saved': (scene: import('@superagent/shared').SceneGraph) => void
    'theme:changed': (tokens: ThemeTokens) => void
    'bus:message': (topic: string, payload: unknown, sourcePluginId: string) => void
    'sandbox:status-changed': (pluginId: string) => void
    'os:windows-changed': () => void
    'host:rebooted': () => void
    'llm:provider-changed': (provider: LlmProviderConfig | null) => void
    'agent:event': (event: AgentEvent) => void
    'agent:status': (status: AgentStatusSummary) => void
    'agent:sessions-updated': (event: AgentSessionsUpdatedEvent) => void
    'agent:session-actions-updated': (state: AgentSessionActionsState) => void
    'agent:memories-updated': (entries: AgentMemoryEntry[]) => void
    'agent:pane-event': (event: AgentPaneEvent) => void
    'agent:tools-updated': () => void
    'agent:emergency-stop': () => void
    'router:updated': () => void
    'router:event': (event: RouterEvent) => void
    'router:status': (status: RouterStatusSummary) => void
    'router:progress-updated': (event: RouterProgressUpdatedEvent) => void
    'router:hooks-updated': (event: RouterHooksUpdatedEvent) => void
    'notifications:state': (state: NotificationCenterState) => void
    'remoteBridge:status': (status: RemoteBridgeStatus) => void
    'remoteBridge:devices-updated': (devices: RemoteDeviceSummary[]) => void
    'voice:state-changed': (state: import('@superagent/shared').VoiceStateSnapshot) => void
    'voice:account-updated': (state: import('@superagent/shared').DeepSeekAccountState) => void
    'voice:session-updated': (state: import('@superagent/shared').VoiceSessionSnapshot | null) => void
    'voice:command': (event: import('@superagent/shared').VoiceCommandEvent) => void
    'voice:transcript-delivered': (
      event: import('@superagent/shared').VoiceTranscriptDeliveredEvent
    ) => void
  }
}

export type HostContext = Context
