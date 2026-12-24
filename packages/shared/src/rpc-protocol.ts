import { z } from 'zod'
import type { DeskPluginManifest, PluginPermission, PluginRect } from './manifest'
import type { LayoutMode, SimpleRect, SnapZone, ThemeTokens } from './scene-schema'
import type { DwindleConfig, SplitAxis } from './dwindle-tree'
import type { MonitorsConfig } from './display'

export type WindowRole = 'desktop' | 'topbar' | 'overlay' | 'recovery'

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

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type LlmProviderType = 'mock-demo' | 'deepseek' | 'openai' | 'ollama' | 'custom'

export interface LlmProviderConfig {
  id: string
  provider: LlmProviderType
  label: string
  baseUrl: string
  model: string
  apiKey?: string
  hasApiKey?: boolean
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

export const DeskpPackageSchema = z.object({
  format: z.literal('superagent-deskp-v1'),
  exportedAt: z.number(),
  manifest: z.record(z.string(), z.unknown()),
  sourceTsx: z.string(),
  hostJs: z.string().optional(),
  bundleJs: z.string().optional(),
  sha256: z.string(),
})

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
  floatingProcesses?: string[]
  altTabTakeover?: boolean
  winDTakeover?: boolean
  taskbarMode?: TaskbarMode
  monitors?: Partial<MonitorsConfig>
  plugins: Record<string, { enabled: boolean; config?: Record<string, unknown> }>
}

export interface DeskPatchConfig {
  desktopAttach?: 'auto' | 'manual'
  desktopLayerMode?: DesktopLayerMode
  windowLayoutMode?: LayoutMode
  dwindle?: Partial<DwindleConfig>
  floatingProcesses?: string[]
  altTabTakeover?: boolean
  winDTakeover?: boolean
  taskbarMode?: TaskbarMode
  activeLlmProvider?: string
  llmProviders?: Record<string, Omit<LlmProviderConfig, 'hasApiKey'>>
  monitors?: Partial<MonitorsConfig>
  plugins?: Record<string, { enabled?: boolean; config?: Record<string, unknown>; dynamic?: boolean }>
}

export interface MergedDeskConfig {
  version: number
  desktopAttach: 'auto' | 'manual'
  desktopLayerMode: DesktopLayerMode
  windowLayoutMode: LayoutMode
  dwindle: DwindleConfig
  floatingProcesses: string[]
  altTabTakeover: boolean
  winDTakeover: boolean
  taskbarMode: TaskbarMode
  activeLlmProvider: string
  llmProviders: Record<string, Omit<LlmProviderConfig, 'hasApiKey'>>
  monitors: MonitorsConfig
  plugins: Record<string, { enabled: boolean; config?: Record<string, unknown>; dynamic?: boolean }>
}
