import type { Context } from '@deepseek-ai/cordis'
import type {
  AiGenerateRequest,
  AiModifyRequest,
  AiPipelineResult,
  AiRepairRequest,
  DesktopInspectSnapshot,
  DeskPluginManifest,
  LlmMessage,
  LlmProviderConfig,
  PluginRect,
  RecoverySnapshot,
  ThemeTokens,
} from '@superagent/shared'
import type { IpcGatewayService } from './services/ipc-gateway'
import type { ConfigPatchService } from './services/config-patch'
import type { PluginProtocolService } from './services/protocol'
import type { JitCompilerService } from './services/jit-compiler'
import type { SandboxHostService } from './services/sandbox-host'
import type { OSBridgeService } from './services/os-bridge'
import type { InspectHostService } from './services/inspect-host'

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

export interface HostRuntimeDeps {
  userdataDir: string
  repoRoot: string
  sharedRuntimeDir: string
  tier2WorkerPath?: string
  sandboxPreloadPath?: string
  nativeHookPath?: string
  getDesktopWindow?: () => Electron.BrowserWindow | null
  getTopbarWindow?: () => Electron.BrowserWindow | null
  getOverlayWindow?: () => Electron.BrowserWindow | null
  getAllWindows?: () => Electron.BrowserWindow[]
  toggleOverlayView?: (view: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null, targetPluginId?: string) => void
  toggleEditMode?: () => void
  openRecovery?: (snapshot: RecoverySnapshot) => void
  getRecoverySnapshot?: () => RecoverySnapshot | null
  rebootHost?: () => Promise<void>
  exitPanicMode?: () => void
  getCurrentTheme?: () => ThemeTokens
  getOccupiedRects?: () => Array<{ id: string; rect: PluginRect }>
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
