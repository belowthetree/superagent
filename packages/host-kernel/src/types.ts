import type { Context } from '@deepseek-ai/cordis'
import type {
  AiGenerateRequest,
  AiModifyRequest,
  AiPipelineResult,
  AiRepairRequest,
  DesktopAttachStatus,
  DesktopInspectSnapshot,
  DesktopLayerMode,
  DeskPluginManifest,
  DwindleConfig,
  DwindleSnapshot,
  FocusBorderState,
  HyprDirection,
  LayoutMode,
  LlmMessage,
  LlmProviderConfig,
  PluginRect,
  RecoverySnapshot,
  SimpleRect,
  SplitAxis,
  TaskbarMode,
  ThemeTokens,
  WindowManagerState,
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
  chat(messages: LlmMessage[], options?: { temperature?: number }): Promise<string>
  listProviders(): LlmProviderConfig[]
  getActiveProvider(): LlmProviderConfig
  setActiveProvider(id: string): Promise<LlmProviderConfig>
  upsertProvider(cfg: Omit<LlmProviderConfig, 'hasApiKey'>): Promise<LlmProviderConfig>
}

export interface AiCreatorServiceContract {
  generatePlugin(req: AiGenerateRequest): Promise<AiPipelineResult>
  modifyPlugin(req: AiModifyRequest): Promise<AiPipelineResult>
  repairPlugin(req: AiRepairRequest): Promise<AiPipelineResult>
  getPluginSource(pluginId: string): Promise<{ manifest: DeskPluginManifest; sourceTsx: string; hostJs?: string } | null>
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
  swapWindow(dir: HyprDirection): boolean
  toggleSplit(hwnd?: string): boolean
  resizeActive(delta: number, hwnd?: string): boolean
  minimizeActive(): boolean
  toggleMaximizeActive(): boolean
  preselectSplit(axis: SplitAxis | null): WindowManagerState
  getTreeSnapshot(): DwindleSnapshot
  updateDwindleConfig(partial: Partial<DwindleConfig>): Promise<WindowManagerState>
  registerLayoutStrategy(strategy: LayoutStrategy): void
  unregisterLayoutStrategy(id: string): boolean
  listLayoutStrategies(): Array<{ id: string; label: string }>
  suppressEventsFor(ms: number): void
  beginShowDesktop(minimizedHwnds?: readonly string[]): void
  endShowDesktop(restoredHwnds?: readonly string[]): void
  handleWinEvent(ev: AltTabHookEvent): void
  syncTilingHotkeys(): void
  clearTilingHotkeys(): void
  refreshFocusBorder(): void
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
  cancel(): void
  getState(): WindowSwitcherState
}

export interface HostRuntimeDeps {
  userdataDir: string
  repoRoot: string
  sharedRuntimeDir: string
  tier2WorkerPath?: string
  sandboxPreloadPath?: string
  nativeHookPath?: string
  isSmokeTest?: boolean
  isLivenessTest?: boolean
  isPanicActive?: () => boolean
  topbarHeight?: number
  hostVersion?: string
  sdkProtocolVersion?: number
  trustedPublicKeys?: Record<string, string>
  getDesktopWindow?: () => Electron.BrowserWindow | null
  getTopbarWindow?: () => Electron.BrowserWindow | null
  getOverlayWindow?: () => Electron.BrowserWindow | null
  getAllWindows?: () => Electron.BrowserWindow[]
  toggleOverlayView?: (
    view: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null,
    targetPluginId?: string,
    opts?: { focus?: boolean }
  ) => void
  getActiveOverlayView?: () => 'launcher' | 'ai-creator' | 'switcher' | 'health' | null
  toggleEditMode?: () => void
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
  getWorkAreaPx?: () => SimpleRect
  getPrimaryDisplayMetrics?: () => { bounds: SimpleRect; scaleFactor: number }
  getOverlayPhysicalBounds?: () => SimpleRect
  onSnapPreviewVisibility?: (active: boolean) => void
  onFocusBorderVisibility?: (active: boolean) => void
  pinDesktopToBottom?: () => void
  refreshTrayMenu?: () => void
  autoGrantPermissions?: boolean
}

export const HOST_RUNTIME_DEPS_SERVICE = 'hostDeps'

declare module '@deepseek-ai/cordis' {
  interface Context {
    hostDeps: HostRuntimeDeps
    gateway: IpcGatewayService
    configPatch: ConfigPatchService
    protocol: PluginProtocolService
    jitCompiler: JitCompilerService
    sandboxHost: SandboxHostService
    osBridge: OSBridgeService
    inspectHost: InspectHostService
    llm: LlmServiceContract
    aiCreator: AiCreatorServiceContract
    wm: WindowManagerServiceContract
    switcher: WindowSwitcherServiceContract
  }

  interface Events {
    'config:patch-changed': (patch: unknown) => void
    'theme:changed': (tokens: ThemeTokens) => void
    'bus:message': (topic: string, payload: unknown, sourcePluginId: string) => void
    'sandbox:status-changed': (pluginId: string) => void
    'host:rebooted': () => void
    'llm:provider-changed': (provider: LlmProviderConfig) => void
  }
}

export type HostContext = Context
