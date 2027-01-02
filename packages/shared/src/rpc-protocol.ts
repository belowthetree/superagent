import type { DeskPluginManifest, PluginPermission, PluginRect } from './manifest'
import type { AppearanceConfig, LayoutMode, SimpleRect, SnapZone, ThemeTokens } from './scene-schema'
import type { DwindleConfig, SplitAxis } from './dwindle-tree'
import type { DeckConfig } from './deck-layout'
import type { SmartOverlayConfig, SmartOverlayConfigPatch } from './smart-overlay'
import type { MonitorsConfig } from './display'
import type { WindowRule } from './window-rules'
import type { AgentConfig, ReasoningOptionItem } from './agent'
import type { VoiceConfig } from './voice'
import type { RemoteBridgeConfig } from './remote'
import type { EdgeDockPluginState } from './edge-dock'
import type { NativeSystemConfig } from './native-system'
import type {
  RouterStatusSummary,
  SandboxEmitTriggerInput,
  SandboxTriggerCommand,
  SandboxTriggerCommandResult,
  TriggerInstanceConfig,
  TriggerProgressSnapshot,
} from './router'

export type WindowRole =
  | 'desktop'
  | 'topbar'
  | 'overlay'
  | 'recovery'
  | 'agent-home'
  | 'agent-settings'
  | 'explorer'
  | 'edge-dock'
  | 'parked-window'
  | 'tray-popup'
  | 'overlay-dock'
  | 'widget-window'

export type SystemTrayItemSource = 'pinned' | 'overflow' | 'system'
export type SystemTrayItemKind = 'app' | 'system'
export type TrayBackendMode = 'proxy' | 'uia-legacy'
export type SystemTraySystemKind =
  | 'ime-mode'
  | 'ime-layout'
  | 'network'
  | 'volume'
  | 'notifications'
  | 'battery'
  | 'other'

export interface SystemTrayItem {
  id: string
  source: SystemTrayItemSource
  index: number
  kind: SystemTrayItemKind
  systemKind?: SystemTraySystemKind
  name: string
  shortLabel: string
  glyph?: string
  iconDataUrl?: string
  isSelf?: boolean
  pinKey?: string
  flashing?: boolean
  proxyKey?: string
  origin?: 'proxy' | 'native-system' | 'uia'
}

export interface SystemTrayListResult {
  ok: boolean
  supported: boolean
  items: SystemTrayItem[]
  error?: string
}

export interface SystemTrayActionRequest {
  source: SystemTrayItemSource
  index: number
  name: string
  isSelf?: boolean
  screenX?: number
  screenY?: number
  id?: string
  proxyKey?: string
  rectPx?: SimpleRect
}

export interface SystemTrayItemRectReport {
  id: string
  proxyKey?: string
  rectPx: SimpleRect
}

export interface RpcRequest {
  id: string
  method: string
  args: unknown[]
}

export interface RpcResponse<T = unknown> {
  id: string
  ok: boolean
  result?: T
  error?: string
}

export interface RpcEventFrame<T = unknown> {
  event: string
  payload: T
  ts: number
}

export interface DeskHostBridge {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  onEvent(handler: (frame: RpcEventFrame) => void): () => void
  sendHeartbeat(): void
  getWindowRole(): WindowRole
  setOverlayInteractive(interactive: boolean): Promise<void>
  setSubscribedEvents?(events: string[]): void
}

export interface SandboxBridge {
  pluginId: string
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    remove(key: string): Promise<void>
    list(): Promise<string[]>
  }
  fs: {
    read(relPath: string): Promise<string>
    write(relPath: string, content: string): Promise<void>
    list(relDir?: string): Promise<string[]>
  }
  clipboard: {
    readText(): Promise<string>
    writeText(text: string): Promise<void>
  }
  shell: {
    openExternal(url: string): Promise<boolean>
    launchApp(target: string): Promise<boolean>
  }
  os: {
    listWindows(): Promise<OsWindowInfo[]>
    focusWindow(hwnd: string): Promise<boolean>
  }
  llm: {
    chat(messages: LlmMessage[], options?: { temperature?: number }): Promise<string>
  }
  bus: {
    publish(topic: string, payload?: unknown): Promise<void>
    subscribe(topic: string, handler: (payload: unknown) => void): () => void
  }
  dock?: {
    getState(): Promise<EdgeDockPluginState | null>
    setPinned(pinned: boolean): Promise<boolean>
    collapse(forceUnpin?: boolean): Promise<boolean>
    setAutoHidePaused(paused: boolean): Promise<boolean>
    onStateChange?(handler: (state: EdgeDockPluginState) => void): () => void
  }
  router?: {
    emitTrigger(
      payload: SandboxEmitTriggerInput
    ): Promise<{ ok: boolean; eventId?: string; dropped?: boolean; error?: string }>
    reportTriggerProgress(
      triggerId: string,
      snapshot: Omit<TriggerProgressSnapshot, 'triggerId'>
    ): Promise<{ ok: boolean; error?: string }>
    replyTriggerCommand(reqId: string, result: SandboxTriggerCommandResult): Promise<boolean>
    onTriggerCommand(handler: (cmd: SandboxTriggerCommand) => void): () => void
    listTriggers(): Promise<TriggerInstanceConfig[]>
    getStatus(): Promise<RouterStatusSummary | null>
  }
  __notifyMounted(): void
  __reportError(error: { message: string; stack?: string; phase?: string }): void
  __onPropsChange(handler: (props: Record<string, unknown>) => void): () => void
  __onThemeChange(handler: (tokens: ThemeTokens) => void): () => void
}

export type IframeToHostMessage =
  | { source: 'superagent-plugin'; pluginId: string; type: 'rpc:call'; reqId: string; method: string; args: unknown[] }
  | { source: 'superagent-plugin'; pluginId: string; type: 'bus:subscribe'; topic: string }
  | { source: 'superagent-plugin'; pluginId: string; type: 'bus:unsubscribe'; topic: string }
  | { source: 'superagent-plugin'; pluginId: string; type: 'plugin:mounted'; trialId?: string }
  | { source: 'superagent-plugin'; pluginId: string; type: 'plugin:error'; trialId?: string; message: string; stack?: string; phase?: string }

export type HostToIframeMessage =
  | { source: 'superagent-host'; type: 'rpc:reply'; reqId: string; ok: boolean; result?: unknown; error?: string }
  | { source: 'superagent-host'; type: 'props:update'; props: Record<string, unknown> }
  | { source: 'superagent-host'; type: 'theme:update'; tokens: ThemeTokens }
  | { source: 'superagent-host'; type: 'bus:event'; topic: string; payload: unknown }
  | { source: 'superagent-host'; type: 'dock:state'; state: EdgeDockPluginState }
  | { source: 'superagent-host'; type: 'trigger:command'; command: SandboxTriggerCommand }

export type PluginStatus = 'active' | 'disabled' | 'trial' | 'error' | 'circuit-broken'

export interface PluginRuntimeState {
  manifest: DeskPluginManifest
  status: PluginStatus
  enabled: boolean
  source: 'builtin' | 'dynamic'
  bundleNonce: number
  lastError?: string
  lastErrorStack?: string
  lastMountedAt?: number
  cpuPercent?: number
  memoryMB?: number
  pid?: number
  workerPid?: number
  circuitBrokenReason?: string
}

export interface ProcessHealthInfo {
  pluginId: string
  name: string
  tier: 0 | 1 | 2
  status: PluginStatus
  pid?: number
  workerPid?: number
  cpuPercent: number
  memoryMB: number
  lastPingMs?: number
  missedPings?: number
  reason?: string
}

export interface PermissionPromptRequest {
  requestId: string
  pluginId: string
  pluginName: string
  permission: PluginPermission
  detail?: string
}

export type PermissionDecision = 'allow-once' | 'allow-always' | 'deny'

export interface BundleImportPromptRequest {
  requestId: string
  pluginId: string
  pluginName: string
  version: string
  tier: 0 | 1 | 2
  buildMode: 'source-jit' | 'prebuilt-bundle'
  permissions: PluginPermission[]
  bundledDependencies: Record<string, string>
  requires: Record<string, string>
  hasHostCjs: boolean
  nativeAddonsCount: number
  bundleSizeBytes: number
  assetCount: number
  thirdPartyPrebuilt: boolean
}

export type BundleImportDecision = 'approve' | 'deny'

export interface LlmToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export interface LlmImagePart {
  mimeType: string
  dataBase64: string
  name?: string
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  images?: LlmImagePart[]
  toolCalls?: LlmToolCall[]
  toolCallId?: string
  name?: string
}

export interface LlmToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface LlmUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface LlmStreamCallbacks {
  onDelta?: (text: string) => void
  onReasoningDelta?: (text: string) => void
  onToolCallDelta?: (index: number, patch: Partial<LlmToolCall>) => void
  onUsage?: (usage: LlmUsage) => void
}

export type ReasoningEffortLevel =
  | 'default'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export const REASONING_EFFORT_OPTIONS: Array<{
  id: ReasoningEffortLevel
  label: string
  desc: string
}> = [
  { id: 'default', label: '默认', desc: '跟随模型默认思考强度' },
  { id: 'none', label: '关闭', desc: '关闭扩展思考（如模型支持）' },
  { id: 'low', label: '低', desc: '轻度思考，响应更快' },
  { id: 'medium', label: '中', desc: '平衡速度与推理深度' },
  { id: 'high', label: '高', desc: '深度推理，适合复杂任务' },
  { id: 'xhigh', label: '极高', desc: '最大思考深度（如模型支持）' },
]

export interface LlmChatStreamRequest {
  messages: LlmMessage[]
  tools?: LlmToolDefinition[]
  temperature?: number
  model?: string
  providerId?: string
  reasoningEffort?: string
  maxRetries?: number
}

export interface LlmChatStreamResult {
  content: string
  reasoning?: string
  toolCalls: LlmToolCall[]
  finishReason?: string
  usage?: LlmUsage
}

export type LlmApiProtocol =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai'

export type LlmProviderType =
  | 'deepseek'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'moonshotai'
  | 'zai'
  | 'ollama'
  | 'custom'

export interface LlmModelDescriptor {
  id: string
  label?: string
  reasoningOptions?: ReasoningOptionItem[]
  defaultReasoning?: string
}

export interface LlmProviderPreset {
  id: Exclude<LlmProviderType, 'custom'>
  label: string
  api: LlmApiProtocol
  baseUrl: string
  defaultModel: string
  envVar?: string
  desc?: string
  models: LlmModelDescriptor[]
}

export const LLM_API_PROTOCOL_OPTIONS: Array<{
  value: LlmApiProtocol
  label: string
  placeholder: string
  hint: string
}> = [
  {
    value: 'openai-completions',
    label: 'OpenAI Completions',
    placeholder: 'https://api.example.com/v1',
    hint: '最通用的兼容协议（DeepSeek、Ollama、硅基流动、vLLM 等）',
  },
  {
    value: 'openai-responses',
    label: 'OpenAI Responses',
    placeholder: 'https://api.openai.com/v1',
    hint: 'OpenAI 新一代 Responses API 协议',
  },
  {
    value: 'anthropic-messages',
    label: 'Anthropic Messages',
    placeholder: 'https://api.anthropic.com/v1',
    hint: 'Claude 原生消息协议（兼容网关通常填至 /v1）',
  },
  {
    value: 'google-generative-ai',
    label: 'Google Gemini',
    placeholder: 'https://generativelanguage.googleapis.com/v1beta',
    hint: 'Gemini API 地址（通常需包含版本路径 /v1beta）',
  },
]

export const THIRD_PARTY_PROVIDER_PRESETS: LlmProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    envVar: 'DEEPSEEK_API_KEY',
    desc: '高性价比中文与代码推理模型',
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    envVar: 'OPENAI_API_KEY',
    desc: 'GPT-4o / GPT-4.1 / o3 系列（Responses API）',
    models: [
      { id: 'gpt-4o-mini', label: 'GPT-4o mini' },
      { id: 'gpt-4o', label: 'GPT-4o' },
      { id: 'gpt-4.1', label: 'GPT-4.1' },
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
      {
        id: 'o3-mini',
        label: 'o3-mini',
        reasoningOptions: REASONING_EFFORT_OPTIONS.filter(
          (o) => o.id === 'default' || o.id === 'low' || o.id === 'medium' || o.id === 'high'
        ),
      },
    ],
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-20250514',
    envVar: 'ANTHROPIC_API_KEY',
    desc: 'Claude Sonnet / Haiku 原生 Messages API',
    models: [
      {
        id: 'claude-sonnet-4-20250514',
        label: 'Claude Sonnet 4',
        reasoningOptions: REASONING_EFFORT_OPTIONS,
      },
      {
        id: 'claude-3-7-sonnet-latest',
        label: 'Claude 3.7 Sonnet',
        reasoningOptions: REASONING_EFFORT_OPTIONS,
      },
      { id: 'claude-3-5-haiku-latest', label: 'Claude 3.5 Haiku' },
    ],
  },
  {
    id: 'google',
    label: 'Google Gemini',
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    envVar: 'GEMINI_API_KEY',
    desc: 'Gemini 2.5 Flash / Pro 原生协议',
    models: [
      {
        id: 'gemini-2.5-flash',
        label: 'Gemini 2.5 Flash',
        reasoningOptions: REASONING_EFFORT_OPTIONS,
      },
      {
        id: 'gemini-2.5-pro',
        label: 'Gemini 2.5 Pro',
        reasoningOptions: REASONING_EFFORT_OPTIONS,
      },
      { id: 'gemini-2.0-flash', label: 'Gemini 2.0 Flash' },
    ],
  },
  {
    id: 'moonshotai',
    label: 'Moonshot Kimi',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    envVar: 'MOONSHOT_API_KEY',
    desc: '月之暗面 Kimi OpenAI 兼容接口',
    models: [
      { id: 'moonshot-v1-8k', label: 'Moonshot v1 8K' },
      { id: 'moonshot-v1-32k', label: 'Moonshot v1 32K' },
      { id: 'kimi-k2-0711-preview', label: 'Kimi K2 Preview' },
    ],
  },
  {
    id: 'zai',
    label: '智谱 Z.AI (GLM)',
    api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5',
    envVar: 'ZHIPU_API_KEY',
    desc: '智谱 GLM OpenAI 兼容接口',
    models: [
      { id: 'glm-4.5', label: 'GLM-4.5' },
      { id: 'glm-4.5-air', label: 'GLM-4.5 Air' },
      { id: 'glm-4-plus', label: 'GLM-4 Plus' },
    ],
  },
  {
    id: 'ollama',
    label: 'Ollama 本地模型',
    api: 'openai-completions',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5-coder:7b',
    desc: '本机 Ollama OpenAI 兼容端点（免 Key）',
    models: [
      { id: 'qwen2.5-coder:7b', label: 'Qwen2.5 Coder 7B' },
      { id: 'qwen3:8b', label: 'Qwen3 8B' },
      { id: 'deepseek-r1:8b', label: 'DeepSeek R1 8B' },
    ],
  },
]

export interface LlmDiscoverModelsRequest {
  api: LlmApiProtocol
  baseUrl: string
  apiKey?: string
  providerId?: string
}

export interface LlmProviderConfig {
  id: string
  provider: LlmProviderType
  api?: LlmApiProtocol
  label: string
  baseUrl: string
  model: string
  models?: LlmModelDescriptor[]
  apiKey?: string
  hasApiKey?: boolean
  enabled?: boolean
  removed?: boolean
}

export interface OsAppInfo {
  id: string
  name: string
  path: string
  category: 'system' | 'app' | 'shortcut'
  icon?: string
}

export interface OsFileInfo {
  path: string
  name: string
  dir: string
  isDir: boolean
  ext?: string
}

export interface OsWindowInfo {
  hwnd: string
  title: string
  bounds: { x: number; y: number; w: number; h: number }
  pid?: number
  processName?: string
  exePath?: string
  iconDataUrl?: string
  windowClass?: string
  windowRole?: 'managed' | 'floating' | 'ignored'
  isMinimized?: boolean
  isMaximized?: boolean
  isForeground?: boolean
  isSuperagent?: boolean
  floatingOverride?: boolean
  displayId?: string
}

export type DesktopLayerMode = 'bottom-lock' | 'workerw' | 'detached'

export type TaskbarMode = 'immersive' | 'autohide' | 'native'

export type SearchBackendMode = 'auto' | 'everything' | 'windows-index' | 'fallback'

export interface TaskbarStatus {
  supported: boolean
  mode: TaskbarMode
  taskbarHidden: boolean
  autoHideActive: boolean
  message: string
}

export interface ShowDesktopState {
  active: boolean
  minimizedCount: number
}

export interface WindowManagerState {
  mode: LayoutMode
  enabled: boolean
  managedCount: number
  floatingHwnds: string[]
  lastAction?: string
  algorithm?: string
  focusedHwnd?: string
  maximizedHwnd?: string
  preselectAxis?: SplitAxis | null
  gapsIn?: number
  gapsOut?: number
  smartGaps?: boolean
}

export interface SnapPreviewState {
  active: boolean
  zones: SnapZone[]
  hoveredIndex: number
  draggedHwnd?: string
  draggedTitle?: string
  displayId?: string
}

export interface FocusBorderState {
  active: boolean
  hwnd?: string
  rect?: SimpleRect
  topClipDip?: number
  isMaximized?: boolean
  dragging?: boolean
  displayId?: string
}

export interface AltTabHookStatus {
  supported: boolean
  running: boolean
  enabled: boolean
  binaryPath?: string
  message: string
}

export interface WindowSwitcherState {
  active: boolean
  interactiveMode: 'alt-hold' | 'manual'
  windows: OsWindowInfo[]
  selectedIndex: number
}

export interface DesktopAttachStatus {
  supported: boolean
  attached: boolean
  mode: 'bottom-lock' | 'workerw-sibling' | 'workerw-child' | 'macos-desktop-level' | 'detached' | 'fallback'
  message: string
}

export interface DesktopInspectSnapshot {
  ts: number
  hostServices: string[]
  rpcMethods: string[]
  busTopics: string[]
  themeTokens: ThemeTokens
  occupiedRects: Array<{ id: string; rect: PluginRect }>
  suggestedFreeRect: { x: number; y: number; w: number; h: number }
  installedPlugins: Array<{
    id: string
    name: string
    tier: 0 | 1 | 2
    status: PluginStatus
    permissions: PluginPermission[]
  }>
  sdkDts: string
  llmProvider: { id: string; provider: LlmProviderType; model: string }
}

export type AiPipelineStage =
  | 'inspecting'
  | 'generating'
  | 'compiling'
  | 'trial-mounting'
  | 'healing'
  | 'committing'
  | 'done'
  | 'failed'

export interface AiPipelineEvent {
  jobId: string
  stage: AiPipelineStage
  attempt: number
  maxAttempts: number
  pluginId?: string
  message: string
  error?: string
  compileMs?: number
}

export interface AiGenerateRequest {
  prompt: string
  preferredId?: string
  forceSelfHealDemo?: boolean
  viewport?: { w: number; h: number }
  occupiedRects?: Array<{ id: string; rect: PluginRect }>
}

export interface AiModifyRequest {
  pluginId: string
  instruction: string
  forceSelfHealDemo?: boolean
}

export interface AiRepairRequest {
  pluginId: string
  errorMessage: string
  errorStack?: string
}

export interface AiPipelineResult {
  ok: boolean
  jobId: string
  pluginId?: string
  manifest?: DeskPluginManifest
  rect?: PluginRect
  attempts: number
  compileMs?: number
  healed: boolean
  history: AiPipelineEvent[]
  error?: string
  sourceTsx?: string
}

export interface TrialMountPayload {
  trialId: string
  pluginId: string
  manifest: DeskPluginManifest
  bundleNonce: number
  timeoutMs: number
  themeTokens: ThemeTokens
}

export interface TrialMountResult {
  ok: boolean
  message?: string
  stack?: string
  phase?: string
}

export interface RecoverySnapshot {
  ts: number
  reason: string
  rolledBack: boolean
  lastError?: string
  failedPlugins: Array<{ id: string; name: string; status: PluginStatus; error?: string }>
}

export interface DeskpPackage {
  format: 'superagent-deskp-v1'
  exportedAt: number
  manifest: DeskPluginManifest
  sourceTsx: string
  hostJs?: string
  bundleJs?: string
  sha256: string
}

export interface DeskBundleConfig {
  version: number
  desktopAttach: 'auto' | 'manual'
  desktopLayerMode?: DesktopLayerMode
  windowLayoutMode?: LayoutMode
  dwindle?: Partial<DwindleConfig>
  deck?: Partial<DeckConfig>
  smartOverlay?: SmartOverlayConfigPatch
  floatingProcesses?: string[]
  windowRules?: WindowRule[]
  altTabTakeover?: boolean
  winDTakeover?: boolean
  taskbarMode?: TaskbarMode
  searchBackend?: SearchBackendMode
  trayBackend?: TrayBackendMode
  osdTakeover?: boolean
  nativeSystem?: Partial<NativeSystemConfig>
  monitors?: Partial<MonitorsConfig>
  appearance?: Partial<AppearanceConfig>
  agent?: Partial<AgentConfig>
  voice?: Partial<VoiceConfig>
  remoteBridge?: Partial<RemoteBridgeConfig>
  plugins: Record<string, { enabled: boolean; config?: Record<string, unknown> }>
}

export interface DeskPatchConfig {
  desktopAttach?: 'auto' | 'manual'
  desktopLayerMode?: DesktopLayerMode
  windowLayoutMode?: LayoutMode
  dwindle?: Partial<DwindleConfig>
  deck?: Partial<DeckConfig>
  smartOverlay?: SmartOverlayConfigPatch
  floatingProcesses?: string[]
  windowRules?: WindowRule[]
  altTabTakeover?: boolean
  winDTakeover?: boolean
  taskbarMode?: TaskbarMode
  searchBackend?: SearchBackendMode
  trayBackend?: TrayBackendMode
  osdTakeover?: boolean
  nativeSystem?: Partial<NativeSystemConfig>
  activeLlmProvider?: string
  llmProviders?: Record<string, Omit<LlmProviderConfig, 'hasApiKey'>>
  monitors?: Partial<MonitorsConfig>
  appearance?: Partial<AppearanceConfig>
  agent?: Partial<AgentConfig>
  voice?: Partial<VoiceConfig>
  remoteBridge?: Partial<RemoteBridgeConfig>
  plugins?: Record<string, { enabled?: boolean; config?: Record<string, unknown>; dynamic?: boolean }>
}

export interface MergedDeskConfig {
  version: number
  desktopAttach: 'auto' | 'manual'
  desktopLayerMode: DesktopLayerMode
  windowLayoutMode: LayoutMode
  dwindle: DwindleConfig
  deck: DeckConfig
  smartOverlay: SmartOverlayConfig
  floatingProcesses: string[]
  windowRules: WindowRule[]
  altTabTakeover: boolean
  winDTakeover: boolean
  taskbarMode: TaskbarMode
  searchBackend?: SearchBackendMode
  trayBackend?: TrayBackendMode
  osdTakeover?: boolean
  nativeSystem: NativeSystemConfig
  activeLlmProvider: string
  llmProviders: Record<string, Omit<LlmProviderConfig, 'hasApiKey'>>
  monitors: MonitorsConfig
  appearance: AppearanceConfig
  agent: AgentConfig
  voice: VoiceConfig
  remoteBridge: RemoteBridgeConfig
  plugins: Record<string, { enabled: boolean; config?: Record<string, unknown>; dynamic?: boolean }>
}
