import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { Service, type Context } from '@deepseek-ai/cordis'
import { resolveUnpackedPath } from './asar-path'
import {
  DEFAULT_HOST_VERSION,
  DeskPluginManifestSchema,
  DeskpBundleV2Schema,
  DeskpPackageSchema,
  HOST_SDK_PROTOCOL_VERSION,
  SENSITIVE_PERMISSIONS,
  SHARED_RUNTIME_EXTERNALS,
  buildDeskpV2HashInput,
  isValidAssetRelPath,
  isValidPluginId,
  normalizeAssetRelPath,
  satisfiesSemverRange,
  type BundleImportDecision,
  type BundleImportPromptRequest,
  type DeskPluginManifest,
  type DeskpBundleV2,
  type DeskpPackage,
  type EdgeDockPluginState,
  type PermissionDecision,
  type PermissionPromptRequest,
  type PluginPermission,
  type PluginRuntimeState,
  type ProcessHealthInfo,
  type SandboxEmitTriggerInput,
  type SandboxTriggerCommand,
  type SandboxTriggerCommandResult,
  type ThemeTokens,
} from '@superagent/shared'
import { scanBundleJsSecurity, scanHostCjsSecurity } from './bundle-security'
import '../types'

const MAX_BUNDLE_JS_BYTES = 5 * 1024 * 1024
const MAX_HOST_CJS_BYTES = 5 * 1024 * 1024
const MAX_TOTAL_ASSETS_BYTES = 20 * 1024 * 1024

function isValidBase64Strict(str: string): boolean {
  if (str === '') return true
  const cleaned = str.replace(/\s+/g, '')
  if (cleaned.length % 4 !== 0) return false
  return /^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)
}

interface Tier2Runtime {
  view: Electron.WebContentsView | null
  worker: Electron.UtilityProcess | null
  lastPingSeq: number
  lastPongTs: number
  missedPings: number
  visible: boolean
  bounds: { x: number; y: number; width: number; height: number }
  /** 子 WebContentsView 当前挂载的目标显示器（undefined 表示主屏）。 */
  displayId?: string
  /** 当前承载该视图的宿主窗口（#desktop / #widget-window / #edge-dock）。 */
  hostWindow?: Electron.BrowserWindow | null
}

interface PluginEntry {
  state: PluginRuntimeState
  sourceTsx: string
  hostJs?: string
  hostCjs?: string
  bundleJs?: string
  assets?: Record<string, string>
  prebuilt?: boolean
  oncePermissions: Set<PluginPermission>
  tier2?: Tier2Runtime
  busUnsubs: Map<string, () => void>
}

interface ElectronSandboxDeps {
  WebContentsView?: typeof Electron.WebContentsView
  utilityProcess?: typeof Electron.utilityProcess
  ipcMain?: Electron.IpcMain
  app?: Electron.App
}

const METHOD_PERMISSION_MAP: Array<[RegExp, PluginPermission]> = [
  [/^fs\./, 'fs.scoped'],
  [/^clipboard\.read/, 'clipboard.read'],
  [/^clipboard\.write/, 'clipboard.write'],
  [/^clipboardHistory\./, 'clipboard.history'],
  [/^shell\./, 'shell.open'],
  [/^os\./, 'os.window'],
  [/^sysNotify\./, 'sys.notify'],
  [/^media\./, 'sys.media'],
  [/^audio\./, 'sys.audio'],
  [/^quickSettings\./, 'sys.quickSettings'],
  [/^llm\./, 'llm.chat'],
  [/^bus\.publish/, 'bus.pub'],
  [/^bus\.subscribe/, 'bus.sub'],
  [/^router\.(emitTrigger|reportTriggerProgress)$/, 'router.trigger.emit'],
  [/^router\.(listTriggers|getStatus)$/, 'router.read'],
  [/^router\.manage\./, 'router.manage'],
]

export class SandboxHostService extends Service {
  static readonly provide = 'sandboxHost'
  static readonly inject = ['gateway', 'configPatch', 'protocol', 'jitCompiler', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly electronDeps: ElectronSandboxDeps
  private readonly plugins = new Map<string, PluginEntry>()
  private readonly pendingPermissions = new Map<
    string,
    {
      prompt: PermissionPromptRequest
      resolve: (decision: PermissionDecision) => void
      timer: NodeJS.Timeout
    }
  >()
  private readonly pendingBundleImports = new Map<
    string,
    {
      prompt: BundleImportPromptRequest
      resolve: (decision: BundleImportDecision) => void
      timer: NodeJS.Timeout
    }
  >()
  private readonly pendingTriggerCommands = new Map<
    string,
    { pluginId: string; resolve: (res: SandboxTriggerCommandResult) => void; timer: NodeJS.Timeout }
  >()
  private readonly triggerCmdState: { seq: number } = { seq: 0 }
  private readonly watchdogState: {
    timer: NodeJS.Timeout | null
    pingSeq: number
  } = { timer: null, pingSeq: 0 }
  private readonly configSyncState: { seq: number } = { seq: 0 }

  constructor(ctx: Context, electronDeps: ElectronSandboxDeps = {}) {
    super(ctx, 'sandboxHost')
    this.ownerCtx = ctx
    this.electronDeps = electronDeps

    this.registerRpcs()
    this.registerSandboxIpc()
    this.startWatchdog()
    ctx.on('config:patch-changed', () => {
      void this.syncEnabledFromConfig()
    })

    ctx.effect(() => () => {
      if (this.watchdogState.timer) {
        clearInterval(this.watchdogState.timer)
        this.watchdogState.timer = null
      }
      for (const [requestId, p] of this.pendingPermissions) {
        clearTimeout(p.timer)
        this.ownerCtx.gateway.broadcast('permission:settled', { requestId })
        p.resolve('deny')
      }
      this.pendingPermissions.clear()
      for (const [requestId, p] of this.pendingBundleImports) {
        clearTimeout(p.timer)
        this.ownerCtx.gateway.broadcast('bundle-import:settled', { requestId })
        p.resolve('deny')
      }
      this.pendingBundleImports.clear()
      this.notifyModalPromptState()
      for (const [, p] of this.pendingTriggerCommands) {
        clearTimeout(p.timer)
        p.resolve({ ok: false, error: 'SandboxHost disposed' })
      }
      this.pendingTriggerCommands.clear()
      this.terminateAllTier2()
    }, 'sandbox-host:cleanup')
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('sandbox.listPlugins', () => this.listPlugins())
    gw.expose('sandbox.getHealthList', () => this.getHealthList())
    gw.expose('sandbox.pluginCall', (pluginId: string, method: string, args: unknown[]) =>
      this.handlePluginCall(pluginId, method, Array.isArray(args) ? args : [])
    )
    gw.expose('sandbox.reportMounted', (pluginId: string) => this.markMounted(pluginId))
    gw.expose('sandbox.reportError', (pluginId: string, error: { message: string; stack?: string }) =>
      this.markError(pluginId, error.message, error.stack)
    )
    gw.expose('sandbox.killPlugin', (pluginId: string, reason?: string) =>
      this.circuitBreak(pluginId, reason || '用户手动熔断停止')
    )
    gw.expose('sandbox.restartPlugin', (pluginId: string) => this.restartPlugin(pluginId))
    gw.expose('sandbox.destroyPlugin', (pluginId: string) => this.destroyPlugin(pluginId))
    gw.expose('sandbox.triggerTier2HangTest', (pluginId: string) => this.triggerTier2HangTest(pluginId))
    gw.expose(
      'sandbox.tier2.mount',
      (
        pluginId: string,
        bounds: { x: number; y: number; width: number; height: number },
        displayId?: string,
        visible?: boolean
      ) => this.mountTier2View(pluginId, bounds, displayId, visible)
    )
    gw.expose(
      'sandbox.tier2.setBounds',
      (pluginId: string, bounds: { x: number; y: number; width: number; height: number }, visible: boolean) =>
        this.setTier2Bounds(pluginId, bounds, visible)
    )
    gw.expose('sandbox.tier2.unmount', (pluginId: string, expectedDisplayId?: string) =>
      this.unmountTier2View(pluginId, expectedDisplayId)
    )
    gw.expose('sandbox.tier2.broadcastTheme', (tokens: ThemeTokens) => this.broadcastThemeToTier2(tokens))
    gw.expose('sandbox.tier2.pushProps', (pluginId: string, props: Record<string, unknown>) =>
      this.pushPropsToTier2(pluginId, props)
    )
    gw.expose('sandbox.getPendingModalPrompts', () => this.getPendingModalPrompts())
    gw.expose('permission.respond', (requestId: string, decision: PermissionDecision) =>
      this.resolvePermissionPrompt(requestId, decision)
    )
    gw.expose('bundleImport.respond', (requestId: string, decision: BundleImportDecision) =>
      this.resolveBundleImportPrompt(requestId, decision)
    )
    gw.expose('plugin.exportDeskp', (pluginId: string) => this.exportDeskp(pluginId))
    gw.expose('plugin.exportDeskpV2', (pluginId: string) => this.exportDeskpV2(pluginId))
    gw.expose('plugin.importDeskp', (rawJson: string) => this.importDeskp(rawJson))
  }

  private registerSandboxIpc(): void {
    const ipcMain = this.electronDeps.ipcMain
    if (!ipcMain) return

    const handleRpc = async (_event: unknown, pluginId: string, method: string, args: unknown[]) => {
      return this.handlePluginCall(pluginId, method, Array.isArray(args) ? args : [])
    }
    const onPong = (_event: unknown, msg: { pluginId: string; seq: number; ts: number }) => {
      this.recordTier2Pong(msg?.pluginId)
    }
    const onMounted = (_event: unknown, msg: { pluginId: string }) => {
      if (msg?.pluginId) this.markMounted(msg.pluginId)
    }
    const onError = (_event: unknown, msg: { pluginId: string; message: string; stack?: string }) => {
      if (msg?.pluginId) this.markError(msg.pluginId, msg.message, msg.stack)
    }

    ipcMain.handle('sandbox:rpc', handleRpc)
    ipcMain.on('sandbox:pong', onPong)
    ipcMain.on('sandbox:mounted', onMounted)
    ipcMain.on('sandbox:error', onError)

    this.ownerCtx.effect(() => () => {
      ipcMain.removeHandler('sandbox:rpc')
      ipcMain.removeListener('sandbox:pong', onPong)
      ipcMain.removeListener('sandbox:mounted', onMounted)
      ipcMain.removeListener('sandbox:error', onError)
    }, 'sandbox-host:ipc')
  }

  private hasActiveTier2(): boolean {
    for (const entry of this.plugins.values()) {
      const t2 = entry.tier2
      if (!t2 || entry.state.status === 'circuit-broken') continue
      const hasView = Boolean(t2.view && !t2.view.webContents.isDestroyed())
      const hasWorker = Boolean(t2.worker)
      if (hasView || hasWorker) return true
    }
    return false
  }

  private syncWatchdog(): void {
    if (!this.hasActiveTier2()) {
      if (this.watchdogState.timer) {
        clearInterval(this.watchdogState.timer)
        this.watchdogState.timer = null
      }
      return
    }
    if (this.watchdogState.timer) return
    this.watchdogState.timer = setInterval(() => {
      if (!this.hasActiveTier2()) {
        this.syncWatchdog()
        return
      }
      this.tickWatchdog()
    }, 1000)
    this.watchdogState.timer.unref?.()
  }

  private startWatchdog(): void {
    this.syncWatchdog()
  }

  tickWatchdog(): void {
    this.watchdogState.pingSeq += 1
    const seq = this.watchdogState.pingSeq
    const now = Date.now()

    for (const [id, entry] of this.plugins) {
      const t2 = entry.tier2
      if (!t2 || entry.state.status !== 'active') continue

      // 检查 ping 响应超时（连续 >= 3 次未响应 / 3000ms）
      if (t2.lastPongTs > 0 && now - t2.lastPongTs > 3500) {
        t2.missedPings += 1
      }
      if (t2.missedPings >= 3) {
        this.circuitBreak(id, `Tier 2 独立进程心跳超时（${t2.missedPings} 次无响应，疑似死循环）`)
        continue
      }

      t2.lastPingSeq = seq
      if (t2.view && !t2.view.webContents.isDestroyed()) {
        try {
          t2.view.webContents.send('sandbox:ping', seq)
        } catch {
          // 忽略
        }
      }
      if (t2.worker) {
        try {
          t2.worker.postMessage({ type: 'ping', seq })
        } catch {
          // 忽略
        }
      }
    }
  }

  recordTier2Pong(pluginId: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry?.tier2) return
    entry.tier2.lastPongTs = Date.now()
    entry.tier2.missedPings = 0
  }

  async registerPlugin(input: {
    manifest: DeskPluginManifest
    sourceTsx: string
    hostJs?: string
    hostCjs?: string
    bundleJs?: string
    assets?: Record<string, string>
    prebuilt?: boolean
    source: 'builtin' | 'dynamic'
    enabled?: boolean
  }): Promise<PluginRuntimeState> {
    const parsedManifest = DeskPluginManifestSchema.parse(input.manifest) as DeskPluginManifest
    const manifest: DeskPluginManifest =
      input.source === 'builtin'
        ? { ...parsedManifest }
        : { ...parsedManifest, builtin: false }
    const isPrebuilt = Boolean(input.prebuilt || manifest.buildMode === 'prebuilt-bundle')
    let bundleJs = input.bundleJs

    if (isPrebuilt) {
      if (!bundleJs || !bundleJs.trim()) {
        throw new Error(`Prebuilt plugin "${manifest.id}" is missing bundleJs`)
      }
    } else if ((manifest.tier === 1 || manifest.tier === 2) && !bundleJs && input.sourceTsx) {
      const compiled = await this.ownerCtx.jitCompiler.compilePlugin(manifest.id, input.sourceTsx)
      if (!compiled.ok || !compiled.code) {
        const msg = compiled.errors.map((e) => e.message).join('; ')
        const errState: PluginRuntimeState = {
          manifest,
          status: 'error',
          enabled: input.enabled ?? true,
          source: input.source,
          bundleNonce: Date.now(),
          lastError: msg,
        }
        const prevErr = this.plugins.get(manifest.id)
        if (prevErr?.tier2) {
          this.terminateTier2Entry(prevErr)
        }
        this.plugins.set(manifest.id, {
          state: errState,
          sourceTsx: input.sourceTsx,
          hostJs: input.hostJs,
          hostCjs: input.hostCjs,
          assets: input.assets,
          prebuilt: isPrebuilt,
          oncePermissions: new Set(),
          busUnsubs: new Map(),
        })
        return errState
      }
      bundleJs = compiled.code
    }

    if (bundleJs && (manifest.tier === 1 || manifest.tier === 2)) {
      this.ownerCtx.protocol.setVirtualPlugin(manifest.id, {
        manifest,
        bundleJs,
        sourceTsx: input.sourceTsx,
        assets: input.assets,
      })
    }

    const prev = this.plugins.get(manifest.id)
    const prevTier2 = prev?.tier2
    const wasMounted = Boolean(prevTier2 && (prevTier2.view || prevTier2.worker))
    const prevBounds = prevTier2?.bounds
    const prevVisible = prevTier2?.visible ?? true
    const prevDisplayId = prevTier2?.displayId
    if (prev?.tier2) {
      this.terminateTier2Entry(prev)
    }

    const state: PluginRuntimeState = {
      manifest,
      status: (input.enabled ?? true) ? 'active' : 'disabled',
      enabled: input.enabled ?? true,
      source: input.source,
      bundleNonce: (prev?.state.bundleNonce ?? 0) + 1,
      lastMountedAt: prev?.state.lastMountedAt,
    }

    const entry: PluginEntry = {
      state,
      sourceTsx: input.sourceTsx,
      hostJs: input.hostJs,
      hostCjs: input.hostCjs,
      bundleJs,
      assets: input.assets,
      prebuilt: isPrebuilt,
      oncePermissions: prev?.oncePermissions ?? new Set(),
      tier2: undefined,
      busUnsubs: prev?.busUnsubs ?? new Map(),
    }
    this.plugins.set(manifest.id, entry)
    if (wasMounted && prevBounds && state.enabled && manifest.tier === 2) {
      this.mountTier2View(manifest.id, prevBounds, prevDisplayId)
      this.setTier2Bounds(manifest.id, prevBounds, prevVisible)
    }
    this.ownerCtx.emit('sandbox:status-changed', manifest.id)
    this.broadcastPluginsUpdated()
    return state
  }

  private checkPrebuiltHostCompat(manifest: DeskPluginManifest): string | null {
    if (manifest.buildMode !== 'prebuilt-bundle') return null
    const expectedSdk = this.ownerCtx.hostDeps.sdkProtocolVersion ?? HOST_SDK_PROTOCOL_VERSION
    const hostVersion = this.ownerCtx.hostDeps.hostVersion ?? DEFAULT_HOST_VERSION
    if (!manifest.engines) {
      return `预构建插件 "${manifest.id}" 缺少 engines 兼容性声明`
    }
    if (manifest.engines.sdkProtocol !== expectedSdk) {
      return `预构建插件兼容性失败：需要 sdkProtocol=${manifest.engines.sdkProtocol}，当前宿主为 ${expectedSdk}`
    }
    if (!satisfiesSemverRange(hostVersion, manifest.engines.superagent)) {
      return `预构建插件兼容性失败：需要宿主版本 "${manifest.engines.superagent}"，当前宿主为 ${hostVersion}`
    }
    for (const [dep, range] of Object.entries(manifest.requires ?? {})) {
      if (!dep.startsWith('ctx.')) continue
      const svcName = dep.slice(4)
      if (!svcName || !this.ownerCtx.get(svcName as never)) {
        return `预构建插件依赖缺失：宿主能力接缝 "${dep}" 未就绪`
      }
      if (!satisfiesSemverRange(String(expectedSdk), range)) {
        return `预构建插件依赖不兼容：宿主能力接缝 "${dep}" 版本 ${expectedSdk} 不满足 "${range}"`
      }
    }
    return null
  }

  async loadDynamicPluginsFromDisk(): Promise<void> {
    const dir = this.ownerCtx.configPatch.dynamicPluginsDir
    if (!fs.existsSync(dir)) return
    const merged = await this.ownerCtx.configPatch.getMerged()
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    const loadedPrebuiltIds: string[] = []

    // 第一阶段：加载动态插件并校验宿主 engines / ctx.* 依赖
    for (const d of entries) {
      if (!d.isDirectory() || !isValidPluginId(d.name)) continue
      if (d.name.startsWith('builtin.') || this.plugins.get(d.name)?.state.source === 'builtin') {
        continue
      }
      try {
        const loaded = await this.ownerCtx.protocol.loadDiskPlugin(d.name)
        if (!loaded) continue
        if (loaded.manifest.id.startsWith('builtin.') || this.plugins.get(loaded.manifest.id)?.state.source === 'builtin') {
          continue
        }
        const safeManifest: DeskPluginManifest = { ...loaded.manifest, builtin: false }
        const cfg = merged.plugins[d.name]
        const enabled = cfg ? cfg.enabled : true
        const isPrebuilt = safeManifest.buildMode === 'prebuilt-bundle'
        await this.registerPlugin({
          manifest: safeManifest,
          sourceTsx: loaded.sourceTsx,
          hostJs: loaded.hostJs,
          hostCjs: loaded.hostCjs,
          bundleJs: loaded.bundleJs || undefined,
          assets: loaded.assets,
          prebuilt: isPrebuilt,
          source: 'dynamic',
          enabled,
        })
        if (isPrebuilt) {
          loadedPrebuiltIds.push(safeManifest.id)
          const hostErr = this.checkPrebuiltHostCompat(safeManifest)
          if (hostErr) {
            this.markError(safeManifest.id, hostErr)
          }
        }
      } catch {
        // 跳过损坏的插件目录；用户可在恢复模式（Recovery）中排查
      }
    }

    // 第二阶段：在所有动态插件注册完成后校验插件间 requires 依赖
    for (const id of loadedPrebuiltIds) {
      const entry = this.plugins.get(id)
      if (!entry || entry.state.status === 'error') continue
      for (const [dep, range] of Object.entries(entry.state.manifest.requires ?? {})) {
        if (dep.startsWith('ctx.')) continue
        const installed = this.plugins.get(dep)
        if (!installed || !installed.state.enabled) {
          this.markError(id, `预构建插件依赖缺失：缺少前置插件 "${dep}" (${range})`)
          break
        }
        if (!satisfiesSemverRange(installed.state.manifest.version, range)) {
          this.markError(
            id,
            `预构建插件依赖不兼容：插件 "${dep}" 版本 ${installed.state.manifest.version} 不满足 "${range}"`
          )
          break
        }
      }
    }
  }

  async syncEnabledFromConfig(): Promise<void> {
    const seq = ++this.configSyncState.seq
    const merged = await this.ownerCtx.configPatch.getMerged()
    if (seq !== this.configSyncState.seq) return
    let changed = false
    const changedIds: string[] = []
    for (const [id, entry] of this.plugins) {
      const cfg = merged.plugins[id]
      if (!cfg) continue
      const nextEnabled = Boolean(cfg.enabled)
      if (entry.state.enabled === nextEnabled) continue
      entry.state.enabled = nextEnabled
      if (!nextEnabled) {
        entry.state.status = 'disabled'
        this.cancelPendingTriggerCommands(id, `Plugin ${id} disabled`)
        if (entry.state.manifest.tier === 2) {
          this.terminateTier2Entry(entry)
        }
      } else if (entry.state.status !== 'circuit-broken') {
        entry.state.status = 'active'
      }
      changed = true
      changedIds.push(id)
    }
    if (changed) {
      for (const id of changedIds) {
        this.ownerCtx.emit('sandbox:status-changed', id)
      }
      this.broadcastPluginsUpdated()
    }
  }

  getPlugin(pluginId: string): PluginRuntimeState | null {
    return this.plugins.get(pluginId)?.state ?? null
  }

  getPluginEntry(pluginId: string): { manifest: DeskPluginManifest; sourceTsx: string; hostJs?: string; bundleJs?: string } | null {
    const e = this.plugins.get(pluginId)
    if (!e) return null
    return {
      manifest: e.state.manifest,
      sourceTsx: e.sourceTsx,
      hostJs: e.hostJs,
      bundleJs: e.bundleJs,
    }
  }

  listPlugins(): PluginRuntimeState[] {
    return Array.from(this.plugins.values()).map((e) => ({ ...e.state }))
  }

  markMounted(pluginId: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry) return
    entry.state.lastMountedAt = Date.now()
    if (entry.state.status !== 'circuit-broken' && entry.state.enabled) {
      entry.state.status = 'active'
      entry.state.lastError = undefined
      entry.state.lastErrorStack = undefined
    }
    this.broadcastPluginsUpdated()
  }

  markError(pluginId: string, message: string, stack?: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry) return
    entry.state.status = 'error'
    entry.state.lastError = message
    entry.state.lastErrorStack = stack
    this.ownerCtx.emit('sandbox:status-changed', pluginId)
    this.broadcastPluginsUpdated()
  }

  private broadcastPluginsUpdated(): void {
    this.ownerCtx.gateway.broadcast('sandbox:plugins-updated', this.listPlugins())
  }

  // ---- 权限闸门 ----
  private requiredPermissionForMethod(method: string): PluginPermission | null {
    for (const [re, perm] of METHOD_PERMISSION_MAP) {
      if (re.test(method)) return perm
    }
    return null
  }

  async ensurePermission(pluginId: string, permission: PluginPermission, detail?: string): Promise<boolean> {
    const entry = this.plugins.get(pluginId)
    if (!entry) return false
    if (!entry.state.manifest.permissions.includes(permission)) {
      return false
    }
    if (!SENSITIVE_PERMISSIONS.has(permission)) return true
    if (entry.state.source === 'builtin' || this.ownerCtx.hostDeps.autoGrantPermissions) return true
    if (entry.oncePermissions.has(permission)) return true
    if (await this.ownerCtx.configPatch.hasPermissionGrant(pluginId, permission)) return true

    // 通过交互式权限弹窗向用户确认
    const requestId = `perm-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const prompt: PermissionPromptRequest = {
      requestId,
      pluginId,
      pluginName: entry.state.manifest.name,
      permission,
      detail,
    }
    const decision = await new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(requestId)
        this.ownerCtx.gateway.broadcast('permission:settled', { requestId })
        this.notifyModalPromptState()
        resolve('deny')
      }, 60000)
      this.pendingPermissions.set(requestId, { prompt, resolve, timer })
      // 先入队再激活主屏 #overlay 交互态，最后广播弹窗事件，避免竞态与死锁。
      this.notifyModalPromptState()
      this.ownerCtx.gateway.broadcast('permission:prompt', prompt)
    })

    if (decision === 'allow-always') {
      await this.ownerCtx.configPatch.grantPermission(pluginId, permission)
      return true
    }
    if (decision === 'allow-once') {
      entry.oncePermissions.add(permission)
      return true
    }
    return false
  }

  resolvePermissionPrompt(requestId: string, decision: PermissionDecision): boolean {
    const pending = this.pendingPermissions.get(requestId)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingPermissions.delete(requestId)
    this.ownerCtx.gateway.broadcast('permission:settled', { requestId })
    this.notifyModalPromptState()
    pending.resolve(decision)
    return true
  }

  getPendingModalPrompts(): {
    permissions: PermissionPromptRequest[]
    bundleImports: BundleImportPromptRequest[]
  } {
    return {
      permissions: Array.from(this.pendingPermissions.values(), (item) => item.prompt),
      bundleImports: Array.from(this.pendingBundleImports.values(), (item) => item.prompt),
    }
  }

  private notifyModalPromptState(): void {
    const active = this.pendingPermissions.size > 0 || this.pendingBundleImports.size > 0
    this.ownerCtx.hostDeps.onModalPromptStateChanged?.(active)
  }

  async handlePluginCall(pluginId: string, method: string, args: unknown[]): Promise<unknown> {
    const entry = this.plugins.get(pluginId)
    if (!entry) throw new Error(`Plugin not registered: ${pluginId}`)
    if (entry.state.status === 'circuit-broken') {
      throw new Error(`Plugin ${pluginId} is circuit-broken`)
    }

    const perm = this.requiredPermissionForMethod(method)
    if (perm) {
      const allowed = await this.ensurePermission(pluginId, perm, `${method}(...)`)
      if (!allowed) {
        if (method === 'router.reportTriggerProgress') {
          return { ok: false, error: 'PERMISSION_DENIED' }
        }
        throw new Error(`Permission denied for plugin "${pluginId}": requires "${perm}"`)
      }
    }

    // 严格按调用方 pluginId 隔离路由插件命名空间存储与作用域文件系统！
    switch (method) {
      case 'storage.get':
        return this.ownerCtx.configPatch.storageGet(pluginId, String(args[0] ?? ''))
      case 'storage.set':
        return this.ownerCtx.configPatch.storageSet(pluginId, String(args[0] ?? ''), args[1])
      case 'storage.remove':
        return this.ownerCtx.configPatch.storageRemove(pluginId, String(args[0] ?? ''))
      case 'storage.list':
        return this.ownerCtx.configPatch.storageList(pluginId)
      case 'fs.read':
        return this.ownerCtx.configPatch.scopedFsRead(pluginId, String(args[0] ?? ''))
      case 'fs.write':
        return this.ownerCtx.configPatch.scopedFsWrite(pluginId, String(args[0] ?? ''), String(args[1] ?? ''))
      case 'fs.list':
        return this.ownerCtx.configPatch.scopedFsList(pluginId, args[0] ? String(args[0]) : '.')
      case 'bus.publish':
        this.ownerCtx.gateway.publishBus(String(args[0] ?? ''), args[1], pluginId)
        return true
      case 'bus.subscribe':
        this.subscribeTier2Bus(pluginId, String(args[0] ?? ''))
        return true
      case 'bus.unsubscribe':
        this.unsubscribeTier2Bus(pluginId, String(args[0] ?? ''))
        return true
      case 'llm.chat': {
        const llm = this.ownerCtx.get('llm')
        if (!llm) throw new Error('LLM service unavailable')
        return llm.chat(args[0] as any, args[1] as any)
      }
      case 'clipboard.readText':
        return this.ownerCtx.gateway.invokeLocal('clipboard.readText', [])
      case 'clipboard.writeText':
        return this.ownerCtx.gateway.invokeLocal('clipboard.writeText', [String(args[0] ?? '')])
      case 'shell.openExternal':
        return this.ownerCtx.gateway.invokeLocal('os.openExternal', [String(args[0] ?? '')])
      case 'shell.launchApp':
        return this.ownerCtx.gateway.invokeLocal('os.launchApp', [String(args[0] ?? '')])
      case 'os.listWindows':
        return this.ownerCtx.gateway.invokeLocal('os.listWindows', [])
      case 'os.focusWindow':
        return this.ownerCtx.gateway.invokeLocal('os.focusWindow', [String(args[0] ?? '')])
      case 'sysNotify.list':
        return this.ownerCtx.gateway.invokeLocal('sysNotify.list', [])
      case 'sysNotify.activate':
        return this.ownerCtx.gateway.invokeLocal('sysNotify.activate', [
          String(args[0] ?? ''),
          args[1] !== undefined ? String(args[1]) : undefined,
        ])
      case 'sysNotify.dismiss':
        return this.ownerCtx.gateway.invokeLocal('sysNotify.dismiss', [
          String(args[0] ?? ''),
          typeof args[1] === 'number' ? args[1] : undefined,
        ])
      case 'media.getState':
        return this.ownerCtx.gateway.invokeLocal('media.getState', [])
      case 'media.control':
        return this.ownerCtx.gateway.invokeLocal('media.control', [
          String(args[0] ?? ''),
          typeof args[1] === 'number' ? args[1] : undefined,
        ])
      case 'audio.getState':
        return this.ownerCtx.gateway.invokeLocal('audio.getState', [])
      case 'audio.setMasterVolume':
        return this.ownerCtx.gateway.invokeLocal('audio.setMasterVolume', [Number(args[0] ?? 0)])
      case 'audio.setMasterMute':
        return this.ownerCtx.gateway.invokeLocal('audio.setMasterMute', [Boolean(args[0])])
      case 'audio.setDefaultDevice':
        return this.ownerCtx.gateway.invokeLocal('audio.setDefaultDevice', [String(args[0] ?? '')])
      case 'audio.setAppVolume':
        return this.ownerCtx.gateway.invokeLocal('audio.setAppVolume', [
          Number(args[0] ?? 0),
          typeof args[1] === 'number' ? args[1] : undefined,
          typeof args[2] === 'boolean' ? args[2] : undefined,
        ])
      case 'quickSettings.getState':
        return this.ownerCtx.gateway.invokeLocal('quickSettings.getState', [])
      case 'quickSettings.setBrightness':
        return this.ownerCtx.gateway.invokeLocal('quickSettings.setBrightness', [
          String(args[0] ?? ''),
          Number(args[1] ?? 0),
        ])
      case 'quickSettings.setPowerMode':
        return this.ownerCtx.gateway.invokeLocal('quickSettings.setPowerMode', [String(args[0] ?? '')])
      case 'quickSettings.setAirplaneMode':
        return this.ownerCtx.gateway.invokeLocal('quickSettings.setAirplaneMode', [Boolean(args[0])])
      case 'quickSettings.ejectDrive':
        return this.ownerCtx.gateway.invokeLocal('quickSettings.ejectDrive', [String(args[0] ?? '')])
      case 'clipboardHistory.list':
        return this.ownerCtx.gateway.invokeLocal('clipboardHistory.list', [
          typeof args[0] === 'number' ? args[0] : undefined,
        ])
      case 'clipboardHistory.delete':
        return this.ownerCtx.gateway.invokeLocal('clipboardHistory.delete', [String(args[0] ?? '')])
      case 'clipboardHistory.clear':
        return this.ownerCtx.gateway.invokeLocal('clipboardHistory.clear', [])
      case 'clipboardHistory.ocr':
        return this.ownerCtx.gateway.invokeLocal('clipboardHistory.ocr', [String(args[0] ?? '')])
      case 'dock.getState':
        return this.ownerCtx.get('edgeDock')?.getState(pluginId) ?? null
      case 'dock.setPinned':
        return this.ownerCtx.get('edgeDock')?.setPinned(pluginId, Boolean(args[0])) ?? false
      case 'dock.collapse':
        return this.ownerCtx.get('edgeDock')?.collapse(pluginId, { forceUnpin: Boolean(args[0]) }) ?? false
      case 'dock.setAutoHidePaused':
        return this.ownerCtx.get('edgeDock')?.setAutoHidePaused(pluginId, Boolean(args[0])) ?? false
      case 'dock.setInputFocused':
        return this.ownerCtx.get('edgeDock')?.setInputFocused(pluginId, Boolean(args[0])) ?? false
      case 'router.emitTrigger': {
        const raw = args[0]
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('router.emitTrigger payload must be an object')
        }
        const payload = raw as SandboxEmitTriggerInput
        const declared = entry.state.manifest.routerTriggers ?? []
        const rawProviderType = String(payload.providerType ?? '').trim()
        const expectedPrefix = `plugin.${pluginId}.`
        const matched = declared.find(
          (d) =>
            rawProviderType === `${expectedPrefix}${d.name}` || rawProviderType === d.name
        )
        if (!matched) {
          throw new Error(
            `Plugin "${pluginId}" is not allowed to emit trigger for providerType "${rawProviderType}"`
          )
        }
        const canonicalProviderType = `${expectedPrefix}${matched.name}`
        const router = this.ownerCtx.get('agentRouter')
        if (!router) {
          return { ok: false, error: 'agentRouter unavailable' }
        }
        return router.ingestPluginTriggerEvent(pluginId, {
          ...payload,
          providerType: canonicalProviderType,
        })
      }
      case 'router.reportTriggerProgress': {
        const triggerId = String(args[0] ?? '')
        const snapshot = args[1]
        const router = this.ownerCtx.get('agentRouter')
        if (!router) {
          return { ok: false, error: 'agentRouter unavailable' }
        }
        return router.ingestPluginTriggerProgress(pluginId, triggerId, snapshot)
      }
      case 'router.replyTriggerCommand':
        return this.resolveTriggerCommandReply(
          pluginId,
          String(args[0] ?? ''),
          (args[1] as SandboxTriggerCommandResult) ?? { ok: true }
        )
      case 'router.listTriggers':
        return this.ownerCtx.get('agentRouter')?.listTriggersForPlugin(pluginId) ?? []
      case 'router.getStatus':
        return this.ownerCtx.get('agentRouter')?.getStatus() ?? null
      default:
        throw new Error(`Disallowed sandbox RPC method: ${method}`)
    }
  }

  private subscribeTier2Bus(pluginId: string, topic: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry || entry.busUnsubs.has(topic)) return
    const unsub = this.ownerCtx.gateway.subscribeBus(topic, (payload) => {
      if (entry.tier2?.view && !entry.tier2.view.webContents.isDestroyed()) {
        entry.tier2.view.webContents.send('sandbox:bus-event', { topic, payload })
      }
    })
    entry.busUnsubs.set(topic, unsub)
  }

  private unsubscribeTier2Bus(pluginId: string, topic: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry) return
    const unsub = entry.busUnsubs.get(topic)
    if (unsub) {
      unsub()
      entry.busUnsubs.delete(topic)
    }
  }

  // ---- Tier 1 后端（受限 node:vm） ----
  async runTier1HostScript(pluginId: string, code: string, timeoutMs = 5000): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const entry = this.plugins.get(pluginId)
    if (!entry) return { ok: false, error: `Plugin not found: ${pluginId}` }
    const sandbox = {
      console: {
        log: (..._args: unknown[]) => undefined,
        warn: (..._args: unknown[]) => undefined,
        error: (..._args: unknown[]) => undefined,
      },
      storage: {
        get: (key: string) => this.ownerCtx.configPatch.storageGet(pluginId, key),
        set: (key: string, val: unknown) => this.ownerCtx.configPatch.storageSet(pluginId, key, val),
      },
      emitBus: (topic: string, payload: unknown) => {
        if (entry.state.manifest.permissions.includes('bus.pub')) {
          this.ownerCtx.gateway.publishBus(topic, payload, pluginId)
        } else {
          throw new Error(`Plugin "${pluginId}" missing bus.pub permission`)
        }
      },
    }
    const vmCtx = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    })
    try {
      const script = new vm.Script(code, { filename: `${pluginId}.host.js` })
      const result = script.runInContext(vmCtx, { timeout: timeoutMs })
      return { ok: true, result }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private getHostWindowForPlugin(pluginId: string, displayId?: string): Electron.BrowserWindow | null {
    const entry = this.plugins.get(pluginId)
    if (entry?.state.manifest.mountMode === 'edge-dock') {
      return this.ownerCtx.hostDeps.getEdgeDockWindow?.(pluginId) ?? null
    }
    const widgetWin = this.ownerCtx.hostDeps.getWidgetWindowForPlugin?.(pluginId, displayId) ?? null
    if (widgetWin && !widgetWin.isDestroyed()) return widgetWin
    return this.ownerCtx.hostDeps.getDesktopWindow?.(displayId) ?? null
  }

  // ---- Tier 2 前端（WebContentsView）+ 后端（utilityProcess） ----
  mountTier2View(
    pluginId: string,
    bounds: { x: number; y: number; width: number; height: number },
    displayId?: string,
    visible = true
  ): boolean {
    const entry = this.plugins.get(pluginId)
    if (!entry || entry.state.manifest.tier !== 2) return false
    if (entry.state.status === 'circuit-broken') return false

    const { WebContentsView } = this.electronDeps
    const isEdgeDock = entry.state.manifest.mountMode === 'edge-dock'
    const hostWin = this.getHostWindowForPlugin(pluginId, displayId)
    if (!WebContentsView || !hostWin || hostWin.isDestroyed()) {
      return false
    }

    if (!entry.tier2) {
      entry.tier2 = {
        view: null,
        worker: null,
        lastPingSeq: 0,
        lastPongTs: Date.now(),
        missedPings: 0,
        visible: true,
        bounds,
        displayId,
      }
    }

    const t2 = entry.tier2
    if (
      !isEdgeDock &&
      t2.view &&
      !t2.view.webContents.isDestroyed() &&
      (t2.hostWindow !== hostWin || t2.displayId !== displayId)
    ) {
      // 无缝跨屏/跨宿主窗口重新挂载（#desktop <-> #widget-window），
      // 无需重启 Tier 2 渲染进程或 utilityProcess worker。
      const oldDisplayId = t2.displayId
      const oldWin =
        t2.hostWindow ??
        (oldDisplayId ? this.ownerCtx.hostDeps.getDesktopWindow?.(oldDisplayId) : null)
      try {
        if (oldWin && oldWin !== hostWin && !oldWin.isDestroyed()) {
          oldWin.contentView.removeChildView(t2.view)
        }
        if (oldWin !== hostWin || !t2.hostWindow) {
          hostWin.contentView.addChildView(t2.view)
        }
        t2.hostWindow = hostWin
        t2.displayId = displayId
      } catch {
        // 忽略显示器热插拔或模式切换期间瞬时的分离/挂载错误
      }
    }

    if (!t2.view || t2.view.webContents.isDestroyed()) {
      const view = new WebContentsView({
        webPreferences: {
          preload: this.ownerCtx.hostDeps.sandboxPreloadPath,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      })
      view.setBackgroundColor('#00000000')
      hostWin.contentView.addChildView(view)

      const wc = view.webContents
      entry.state.pid = wc.getOSProcessId()
      wc.on('did-finish-load', () => {
        if (wc.isDestroyed()) return
        entry.state.pid = wc.getOSProcessId()
        const theme = this.ownerCtx.hostDeps.getCurrentTheme?.()
        if (theme) {
          wc.send('sandbox:theme', theme)
        }
        if (isEdgeDock) {
          const st = this.ownerCtx.get('edgeDock')?.getState(pluginId)
          if (st) wc.send('sandbox:dock-state', st)
        }
        this.markMounted(pluginId)
      })
      if (isEdgeDock) {
        wc.on('before-input-event', (_event, input) => {
          if (
            input.type === 'keyDown' &&
            input.key === 'Escape' &&
            !input.control &&
            !input.alt &&
            !input.meta
          ) {
            this.ownerCtx.get('edgeDock')?.collapse(pluginId, { forceUnpin: true })
          }
        })
      }
      wc.on('render-process-gone', (_ev, details) => {
        this.circuitBreak(pluginId, `渲染进程异常退出: ${details.reason}`)
      })
      wc.on('unresponsive', () => {
        this.circuitBreak(pluginId, '渲染进程无响应 (Unresponsive)')
      })

      t2.view = view
      t2.hostWindow = hostWin
      t2.displayId = displayId
      t2.lastPongTs = Date.now()
      t2.missedPings = 0
      void wc.loadURL(`plugin://${pluginId}/index.html?v=${entry.state.bundleNonce}`)
    }

    // 若插件定义了 hostCjs（预构建）或 hostJs（内联脚本），则拉起 utilityProcess worker
    const workerCode = entry.hostCjs ?? entry.hostJs
    const workerFormat: 'cjs' | 'script' = entry.hostCjs ? 'cjs' : 'script'
    if (workerCode && !t2.worker && this.electronDeps.utilityProcess && this.ownerCtx.hostDeps.tier2WorkerPath) {
      try {
        const resolvedWorkerPath = resolveUnpackedPath(this.ownerCtx.hostDeps.tier2WorkerPath)
        const workerDir = path.dirname(resolvedWorkerPath)
        const worker = this.electronDeps.utilityProcess.fork(resolvedWorkerPath, [], {
          serviceName: `superagent-plugin-${pluginId}`,
          execArgv: ['--permission', `--allow-fs-read=${workerDir}`],
        })
        t2.worker = worker
        worker.on('spawn', () => {
          entry.state.workerPid = worker.pid
          worker.postMessage({ type: 'init', pluginId, code: workerCode, format: workerFormat })
          this.broadcastPluginsUpdated()
        })
        worker.on(
          'message',
          (msg: {
            type?: string
            topic?: string
            reqId?: string
            triggerId?: string
            snapshot?: unknown
            result?: unknown
            payload?: unknown
            error?: string
          }) => {
            if (msg?.type === 'pong') {
              this.recordTier2Pong(pluginId)
            } else if (msg?.type === 'bus:publish' && msg.topic) {
              if (entry.state.manifest.permissions.includes('bus.pub')) {
                this.ownerCtx.gateway.publishBus(msg.topic, msg.payload, pluginId)
              }
            } else if (msg?.type === 'router:emitTrigger') {
              // P1-6：权限拒绝或单次触发校验失败仅记警告，不将整个插件打成 error 崩溃态
              void this.handlePluginCall(pluginId, 'router.emitTrigger', [msg.payload]).catch(
                (err) => {
                  console.warn(
                    `[sandbox-host] Tier 2 worker trigger emit rejected for "${pluginId}":`,
                    err instanceof Error ? err.message : String(err)
                  )
                }
              )
            } else if (msg?.type === 'router:reportTriggerProgress') {
              void this.handlePluginCall(pluginId, 'router.reportTriggerProgress', [
                msg.triggerId,
                msg.snapshot,
              ]).catch((err) => {
                console.warn(
                  `[sandbox-host] Tier 2 worker progress report rejected for "${pluginId}":`,
                  err instanceof Error ? err.message : String(err)
                )
              })
            } else if (msg?.type === 'router:replyTriggerCommand') {
              this.resolveTriggerCommandReply(
                pluginId,
                String(msg.reqId ?? ''),
                (msg.result as SandboxTriggerCommandResult) ?? { ok: true }
              )
            } else if (msg?.type === 'error' && msg.error) {
              this.markError(pluginId, msg.error)
            }
          }
        )
        worker.on('exit', (code) => {
          if (t2.worker === worker) {
            t2.worker = null
            entry.state.workerPid = undefined
          }
          this.syncWatchdog()
          if (entry.state.status === 'active' && code !== 0) {
            this.circuitBreak(pluginId, `Tier 2 后端子进程异常退出 (exit ${code})`)
          }
        })
      } catch {
        // 若 utilityProcess 不可用则视为非致命错误
      }
    }

    this.syncWatchdog()
    this.setTier2Bounds(pluginId, bounds, visible)
    return true
  }

  setTier2Bounds(
    pluginId: string,
    bounds: { x: number; y: number; width: number; height: number },
    visible: boolean
  ): boolean {
    const entry = this.plugins.get(pluginId)
    const view = entry?.tier2?.view
    if (!entry?.tier2 || !view || view.webContents.isDestroyed()) return false
    entry.tier2.bounds = bounds
    entry.tier2.visible = visible
    if (!visible || bounds.width <= 0 || bounds.height <= 0) {
      view.setVisible(false)
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    } else {
      view.setVisible(true)
      view.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.max(1, Math.round(bounds.width)),
        height: Math.max(1, Math.round(bounds.height)),
      })
    }
    return true
  }

  unmountTier2View(pluginId: string, expectedDisplayId?: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry?.tier2) return
    if (
      expectedDisplayId &&
      (!entry.tier2.hostWindow ||
        (entry.tier2.displayId && entry.tier2.displayId !== expectedDisplayId))
    ) {
      // 视图已分离待迁移或已被重新挂载到其他显示器；忽略过期的卸载请求。
      return
    }
    const hostWin =
      entry.tier2.hostWindow ?? this.getHostWindowForPlugin(pluginId, entry.tier2.displayId)
    if (entry.tier2.view) {
      try {
        if (hostWin && !hostWin.isDestroyed()) {
          hostWin.contentView.removeChildView(entry.tier2.view)
        }
        if (!entry.tier2.view.webContents.isDestroyed()) {
          entry.tier2.view.webContents.close()
        }
      } catch {
        // 忽略销毁清理错误
      }
      entry.tier2.view = null
    }
    if (entry.tier2.worker) {
      try {
        entry.tier2.worker.kill()
      } catch {
        // 忽略子进程清理错误
      }
      entry.tier2.worker = null
      entry.state.workerPid = undefined
    }
    entry.tier2.hostWindow = null
    entry.tier2.displayId = undefined
    for (const unsub of entry.busUnsubs.values()) {
      unsub()
    }
    entry.busUnsubs.clear()
    this.syncWatchdog()
  }

  /**
   * 分离（不关闭）即将销毁的显示器上托管的所有 Tier 2 视图。
   * 渲染进程与 worker 保持存活，以便主桌面重新挂载它们。
   */
  detachTier2View(pluginId: string, expectedHostWin?: Electron.BrowserWindow | null): boolean {
    const entry = this.plugins.get(pluginId)
    const t2 = entry?.tier2
    if (!t2?.view) return false
    const hostWin = t2.hostWindow ?? this.getHostWindowForPlugin(pluginId, t2.displayId)
    if (expectedHostWin && hostWin && hostWin !== expectedHostWin) return false
    try {
      if (hostWin && !hostWin.isDestroyed()) {
        hostWin.contentView.removeChildView(t2.view)
      }
    } catch {
      // 忽略分离期间的瞬时错误
    }
    t2.hostWindow = null
    t2.displayId = undefined
    return true
  }

  detachTier2ViewsForDisplay(displayId: string): number {
    const desktopWin = this.ownerCtx.hostDeps.getDesktopWindow?.(displayId)
    let detached = 0
    for (const entry of this.plugins.values()) {
      if (entry.state.manifest.mountMode === 'edge-dock') continue
      const t2 = entry.tier2
      if (!t2?.view || t2.displayId !== displayId) continue
      const hostWin = t2.hostWindow ?? desktopWin
      try {
        if (hostWin && !hostWin.isDestroyed()) {
          hostWin.contentView.removeChildView(t2.view)
        }
      } catch {
        // 忽略显示器热拔出期间瞬时的分离错误
      }
      t2.hostWindow = null
      t2.displayId = undefined
      detached += 1
    }
    return detached
  }

  detachAllDesktopTier2Views(): number {
    let detached = 0
    for (const entry of this.plugins.values()) {
      if (entry.state.manifest.mountMode === 'edge-dock') continue
      const t2 = entry.tier2
      if (!t2?.view) continue
      const hostWin =
        t2.hostWindow ?? this.getHostWindowForPlugin(entry.state.manifest.id, t2.displayId)
      try {
        if (hostWin && !hostWin.isDestroyed()) {
          hostWin.contentView.removeChildView(t2.view)
        }
      } catch {
        // 忽略模式切换期间瞬时的分离错误
      }
      t2.hostWindow = null
      t2.displayId = undefined
      detached += 1
    }
    return detached
  }

  private terminateTier2Entry(entry: PluginEntry): void {
    const hostWin =
      entry.tier2?.hostWindow ??
      this.getHostWindowForPlugin(entry.state.manifest.id, entry.tier2?.displayId)
    if (entry.tier2?.view) {
      try {
        if (hostWin && !hostWin.isDestroyed()) {
          hostWin.contentView.removeChildView(entry.tier2.view)
        }
        if (!entry.tier2.view.webContents.isDestroyed()) {
          entry.tier2.view.webContents.forcefullyCrashRenderer?.()
          entry.tier2.view.webContents.close()
        }
      } catch {
        // 忽略
      }
      entry.tier2.view = null
      entry.tier2.hostWindow = null
    }
    if (entry.tier2?.worker) {
      try {
        entry.tier2.worker.kill()
      } catch {
        // 忽略
      }
      entry.tier2.worker = null
    }
    for (const unsub of entry.busUnsubs.values()) {
      unsub()
    }
    entry.busUnsubs.clear()
    this.syncWatchdog()
  }

  terminateAllTier2(): void {
    for (const entry of this.plugins.values()) {
      this.cancelPendingTriggerCommands(entry.state.manifest.id, 'Sandbox shutting down')
      this.terminateTier2Entry(entry)
    }
  }

  private cancelPendingTriggerCommands(pluginId: string, reason: string): void {
    for (const [reqId, pending] of Array.from(this.pendingTriggerCommands.entries())) {
      if (pending.pluginId !== pluginId) continue
      clearTimeout(pending.timer)
      this.pendingTriggerCommands.delete(reqId)
      pending.resolve({ ok: false, error: reason })
    }
  }

  sendTriggerCommand(
    pluginId: string,
    cmd: Omit<SandboxTriggerCommand, 'reqId'>,
    timeoutMs = 8000
  ): Promise<SandboxTriggerCommandResult> {
    const entry = this.plugins.get(pluginId)
    if (!entry) {
      return Promise.resolve({ ok: false, error: `Plugin not registered: ${pluginId}` })
    }
    if (cmd.action !== 'stop') {
      if (
        !entry.state.enabled ||
        entry.state.status === 'circuit-broken' ||
        entry.state.status === 'error'
      ) {
        return Promise.resolve({
          ok: false,
          error: `Plugin "${pluginId}" is unavailable (status=${entry.state.status})`,
        })
      }
    }

    const reqId = `trgcmd-${++this.triggerCmdState.seq}-${Date.now().toString(36)}`
    const fullCmd: SandboxTriggerCommand = { ...cmd, reqId }

    return new Promise<SandboxTriggerCommandResult>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingTriggerCommands.has(reqId)) return
        this.pendingTriggerCommands.delete(reqId)
        if (cmd.action === 'stop') {
          resolve({ ok: true, summary: 'stop timeout (plugin assumed stopped)' })
        } else {
          resolve({
            ok: false,
            error: `Trigger command "${cmd.action}" timed out for plugin "${pluginId}"`,
          })
        }
      }, timeoutMs)
      timer.unref?.()
      this.pendingTriggerCommands.set(reqId, { pluginId, resolve, timer })

      try {
        if (entry.tier2?.worker) {
          entry.tier2.worker.postMessage({ type: 'trigger:command', command: fullCmd })
        }
      } catch {
        // 忽略 worker 发送异常
      }
      try {
        const wc = entry.tier2?.view?.webContents
        if (wc && !wc.isDestroyed()) {
          wc.send('sandbox:trigger-command', fullCmd)
        }
      } catch {
        // 忽略 view 发送异常
      }
      try {
        this.ownerCtx.gateway.broadcast('sandbox:trigger-command', {
          pluginId,
          command: fullCmd,
        })
      } catch {
        // 忽略广播异常
      }
    })
  }

  resolveTriggerCommandReply(
    pluginId: string,
    reqId: string,
    result: SandboxTriggerCommandResult
  ): boolean {
    const pending = this.pendingTriggerCommands.get(reqId)
    if (!pending || pending.pluginId !== pluginId) return false
    // 多端广播防抢答：忽略未注册处理器的占位回执，等待真正处理该命令的沙箱端返回
    if (result && result.ok === false && result.error === 'UNHANDLED') {
      return false
    }
    clearTimeout(pending.timer)
    this.pendingTriggerCommands.delete(reqId)
    pending.resolve(result)
    return true
  }

  broadcastThemeToTier2(tokens: ThemeTokens): void {
    for (const entry of this.plugins.values()) {
      const wc = entry.tier2?.view?.webContents
      if (wc && !wc.isDestroyed()) {
        wc.send('sandbox:theme', tokens)
      }
    }
  }

  pushPropsToTier2(pluginId: string, props: Record<string, unknown>): void {
    const wc = this.plugins.get(pluginId)?.tier2?.view?.webContents
    if (wc && !wc.isDestroyed()) {
      wc.send('sandbox:props', props)
    }
  }

  pushDockStateToTier2(pluginId: string, state: EdgeDockPluginState): void {
    const wc = this.plugins.get(pluginId)?.tier2?.view?.webContents
    if (wc && !wc.isDestroyed()) {
      wc.send('sandbox:dock-state', state)
    }
  }

  circuitBreak(pluginId: string, reason: string): boolean {
    const entry = this.plugins.get(pluginId)
    if (!entry) return false
    this.cancelPendingTriggerCommands(pluginId, `Plugin circuit-broken: ${reason}`)
    this.terminateTier2Entry(entry)
    entry.state.status = 'circuit-broken'
    entry.state.circuitBrokenReason = reason
    entry.state.lastError = reason
    this.ownerCtx.emit('sandbox:status-changed', pluginId)
    this.ownerCtx.gateway.broadcast('sandbox:circuit-broken', {
      pluginId,
      name: entry.state.manifest.name,
      reason,
    })
    this.broadcastPluginsUpdated()
    return true
  }

  /**
   * 模拟卡死的 Tier 2 插件（`while(true) {}`），用于 Phase 5 验证。
   */
  triggerTier2HangTest(pluginId: string): boolean {
    const entry = this.plugins.get(pluginId)
    if (!entry) return false
    if (entry.tier2?.worker) {
      entry.tier2.worker.postMessage({ type: 'hang' })
    }
    const wc = entry.tier2?.view?.webContents
    if (wc && !wc.isDestroyed()) {
      void wc.executeJavaScript('while (true) {}').catch(() => undefined)
      return true
    }
    // 在无真实 WebContentsView 的无头/测试环境中，注册模拟的卡死 Tier 2 状态
    if (!entry.tier2) {
      entry.tier2 = {
        view: null,
        worker: null,
        lastPingSeq: 0,
        lastPongTs: Date.now() - 10000,
        missedPings: 3,
        visible: true,
        bounds: { x: 0, y: 0, width: 320, height: 220 },
      }
    } else {
      entry.tier2.lastPongTs = Date.now() - 10000
      entry.tier2.missedPings = 3
    }
    return true
  }

  async restartPlugin(pluginId: string): Promise<boolean> {
    const entry = this.plugins.get(pluginId)
    if (!entry) return false
    this.terminateTier2Entry(entry)
    this.ownerCtx.get('edgeDock')?.resetTransientLocks(pluginId)
    entry.state.status = 'active'
    entry.state.enabled = true
    entry.state.circuitBrokenReason = undefined
    entry.state.lastError = undefined
    entry.state.bundleNonce += 1
    this.ownerCtx.emit('sandbox:status-changed', pluginId)
    if (entry.tier2) {
      entry.tier2.lastPongTs = Date.now()
      entry.tier2.missedPings = 0
      if (entry.state.manifest.tier === 2) {
        this.mountTier2View(
          pluginId,
          entry.tier2.bounds,
          entry.tier2.displayId,
          entry.tier2.visible
        )
      }
    }
    this.broadcastPluginsUpdated()
    return true
  }

  async destroyPlugin(pluginId: string): Promise<boolean> {
    const entry = this.plugins.get(pluginId)
    if (!entry) return false
    this.cancelPendingTriggerCommands(pluginId, `Plugin destroyed: ${pluginId}`)
    this.terminateTier2Entry(entry)
    this.ownerCtx.protocol.clearVirtualPlugin(pluginId)
    if (entry.state.source === 'dynamic') {
      const dir = path.join(this.ownerCtx.configPatch.dynamicPluginsDir, pluginId)
      if (fs.existsSync(dir)) {
        await fsp.rm(dir, { recursive: true, force: true })
      }
      await this.ownerCtx.configPatch.removePluginFromPatch(pluginId)
    } else {
      await this.ownerCtx.configPatch.setPluginEnabled(pluginId, false)
    }
    this.plugins.delete(pluginId)
    this.ownerCtx.emit('sandbox:status-changed', pluginId)
    this.ownerCtx.gateway.broadcast('sandbox:plugin-destroyed', { pluginId })
    this.broadcastPluginsUpdated()
    return true
  }

  getHealthList(): ProcessHealthInfo[] {
    const metricsByPid = new Map<number, { cpu: number; memMB: number }>()
    const metrics = this.electronDeps.app?.getAppMetrics?.() ?? []
    for (const m of metrics) {
      metricsByPid.set(m.pid, {
        cpu: Math.round((m.cpu?.percentCPUUsage ?? 0) * 10) / 10,
        memMB: Math.round(((m.memory?.workingSetSize ?? 0) / 1024) * 10) / 10,
      })
    }

    const list: ProcessHealthInfo[] = []
    for (const entry of this.plugins.values()) {
      const { state, tier2 } = entry
      const proc = state.pid ? metricsByPid.get(state.pid) : undefined
      const workerProc = state.workerPid ? metricsByPid.get(state.workerPid) : undefined
      list.push({
        pluginId: state.manifest.id,
        name: state.manifest.name,
        tier: state.manifest.tier,
        status: state.status,
        pid: state.pid,
        workerPid: state.workerPid,
        cpuPercent: Math.round(((proc?.cpu ?? 0) + (workerProc?.cpu ?? 0)) * 10) / 10,
        memoryMB: Math.round(((proc?.memMB ?? 0) + (workerProc?.memMB ?? 0)) * 10) / 10,
        lastPingMs: tier2?.lastPongTs ? Date.now() - tier2.lastPongTs : undefined,
        missedPings: tier2?.missedPings,
        reason: state.circuitBrokenReason ?? state.lastError,
      })
    }
    return list
  }

  resolveBundleImportPrompt(requestId: string, decision: BundleImportDecision): boolean {
    const pending = this.pendingBundleImports.get(requestId)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingBundleImports.delete(requestId)
    this.ownerCtx.gateway.broadcast('bundle-import:settled', { requestId })
    this.notifyModalPromptState()
    pending.resolve(decision)
    return true
  }

  private async requestBundleImportApproval(pkg: DeskpBundleV2): Promise<boolean> {
    const requestId = `bundle-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const prompt: BundleImportPromptRequest = {
      requestId,
      pluginId: pkg.manifest.id,
      pluginName: pkg.manifest.name,
      version: pkg.manifest.version,
      tier: pkg.manifest.tier,
      buildMode: pkg.manifest.buildMode,
      permissions: pkg.manifest.permissions,
      bundledDependencies: pkg.manifest.bundledDependencies ?? {},
      requires: pkg.manifest.requires ?? {},
      hasHostCjs: Boolean(pkg.hostCjs),
      nativeAddonsCount: pkg.manifest.nativeAddons?.length ?? 0,
      bundleSizeBytes: Buffer.byteLength(pkg.bundleJs, 'utf8') + Buffer.byteLength(pkg.hostCjs ?? '', 'utf8'),
      assetCount: Object.keys(pkg.assets ?? {}).length,
      thirdPartyPrebuilt: pkg.manifest.buildMode === 'prebuilt-bundle',
    }
    const decision = await new Promise<BundleImportDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingBundleImports.delete(requestId)
        this.ownerCtx.gateway.broadcast('bundle-import:settled', { requestId })
        this.notifyModalPromptState()
        resolve('deny')
      }, 60000)
      this.pendingBundleImports.set(requestId, { prompt, resolve, timer })
      // 先入队再激活主屏 #overlay 交互态，最后广播弹窗事件，避免竞态与死锁。
      this.notifyModalPromptState()
      this.ownerCtx.gateway.broadcast('bundle-import:prompt', prompt)
    })
    return decision === 'approve'
  }

  private assertNotBuiltinOverride(pluginId: string, manifest: { builtin?: boolean }): void {
    if (manifest.builtin === true) {
      throw new Error('.deskp 安全拦截：第三方插件禁止声明 builtin=true')
    }
    if (pluginId.startsWith('builtin.') || this.plugins.get(pluginId)?.state.source === 'builtin') {
      throw new Error(`.deskp 安全拦截：禁止覆盖官方内置插件 "${pluginId}"`)
    }
  }

  validateDeskpV2(
    raw: unknown,
    opts?: { allowNativeAddons?: boolean }
  ): DeskpBundleV2 {
    // 步骤 1：Zod schema 校验 + 规范化 SHA-256 + 可选 Ed25519 签名 + 内置插件保护
    const parsed = DeskpBundleV2Schema.parse(raw) as DeskpBundleV2
    const hashInput = buildDeskpV2HashInput(parsed)
    const expectedHash = crypto.createHash('sha256').update(hashInput).digest('hex')
    if (parsed.sha256.toLowerCase() !== expectedHash.toLowerCase()) {
      throw new Error('.deskp v2 校验失败：SHA-256 摘要不匹配')
    }
    this.assertNotBuiltinOverride(parsed.manifest.id, parsed.manifest)
    if (parsed.signature) {
      const pubKeyPem = this.ownerCtx.hostDeps.trustedPublicKeys?.[parsed.signature.keyId]
      if (!pubKeyPem) {
        throw new Error(`.deskp v2 签名校验失败：未受信任的公钥 keyId "${parsed.signature.keyId}"`)
      }
      if (!isValidBase64Strict(parsed.signature.sig)) {
        throw new Error('.deskp v2 签名校验失败：Ed25519 签名不是合法 base64 编码')
      }
      let sigOk = false
      try {
        sigOk = crypto.verify(
          null,
          Buffer.from(hashInput, 'utf8'),
          pubKeyPem,
          Buffer.from(parsed.signature.sig, 'base64')
        )
      } catch (err) {
        throw new Error(
          `.deskp v2 签名校验失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
      if (!sigOk) {
        throw new Error('.deskp v2 签名校验失败：Ed25519 签名无效')
      }
    }

    // 步骤 2：宿主兼容性、shared-runtime externals 与 requires 声明校验
    const expectedSdk = this.ownerCtx.hostDeps.sdkProtocolVersion ?? HOST_SDK_PROTOCOL_VERSION
    if (parsed.manifest.engines.sdkProtocol !== expectedSdk) {
      throw new Error(
        `.deskp v2 兼容性校验失败：需要 sdkProtocol=${parsed.manifest.engines.sdkProtocol}，当前宿主为 ${expectedSdk}`
      )
    }
    const hostVersion = this.ownerCtx.hostDeps.hostVersion ?? DEFAULT_HOST_VERSION
    if (!satisfiesSemverRange(hostVersion, parsed.manifest.engines.superagent)) {
      throw new Error(
        `.deskp v2 兼容性校验失败：需要宿主版本 "${parsed.manifest.engines.superagent}"，当前宿主为 ${hostVersion}`
      )
    }
    for (const ext of parsed.manifest.externals ?? []) {
      if (!Object.prototype.hasOwnProperty.call(SHARED_RUNTIME_EXTERNALS, ext)) {
        throw new Error(
          `.deskp v2 externals 校验失败：宿主 shared-runtime 不提供 "${ext}"`
        )
      }
    }
    for (const [dep, range] of Object.entries(parsed.manifest.requires ?? {})) {
      if (dep.startsWith('ctx.')) {
        const svcName = dep.slice(4)
        if (!svcName || !this.ownerCtx.get(svcName as never)) {
          throw new Error(`.deskp v2 依赖校验失败：宿主能力接缝 "${dep}" 未就绪`)
        }
        if (!satisfiesSemverRange(String(expectedSdk), range)) {
          throw new Error(
            `.deskp v2 依赖校验失败：宿主能力接缝 "${dep}" 版本 ${expectedSdk} 不满足 "${range}"`
          )
        }
      } else {
        const installed = this.plugins.get(dep)
        if (!installed || !installed.state.enabled) {
          throw new Error(`.deskp v2 依赖校验失败：缺少前置插件 "${dep}" (${range})`)
        }
        if (!satisfiesSemverRange(installed.state.manifest.version, range)) {
          throw new Error(
            `.deskp v2 依赖校验失败：插件 "${dep}" 版本 ${installed.state.manifest.version} 不满足 "${range}"`
          )
        }
      }
    }

    // 步骤 3：体积限制、静态资源路径/base64 校验、静态安全扫描与 nativeAddon 策略
    if (Buffer.byteLength(parsed.bundleJs, 'utf8') > MAX_BUNDLE_JS_BYTES) {
      throw new Error('.deskp v2 安全拦截：bundleJs 体积超过 5MB 上限')
    }
    if (parsed.hostCjs && Buffer.byteLength(parsed.hostCjs, 'utf8') > MAX_HOST_CJS_BYTES) {
      throw new Error('.deskp v2 安全拦截：hostCjs 体积超过 5MB 上限')
    }

    const normalizedAssets: Record<string, string> = {}
    let totalAssetBytes = 0
    for (const [rawKey, b64] of Object.entries(parsed.assets ?? {})) {
      const normKey = normalizeAssetRelPath(rawKey)
      if (!isValidAssetRelPath(normKey)) {
        throw new Error(`.deskp v2 安全拦截：非法静态资源路径 "${rawKey}"`)
      }
      if (Object.prototype.hasOwnProperty.call(normalizedAssets, normKey)) {
        throw new Error(`.deskp v2 安全拦截：存在重复的静态资源路径 "${normKey}"`)
      }
      if (!isValidBase64Strict(b64)) {
        throw new Error(`.deskp v2 安全拦截：静态资源 "${rawKey}" 不是合法 base64 编码`)
      }
      const bytes = Buffer.from(b64, 'base64')
      totalAssetBytes += bytes.length
      if (totalAssetBytes > MAX_TOTAL_ASSETS_BYTES) {
        throw new Error('.deskp v2 安全拦截：静态资源总体积超过 20MB 上限')
      }
      normalizedAssets[normKey] = b64
    }

    scanBundleJsSecurity(parsed.bundleJs)
    if (parsed.hostCjs) {
      scanHostCjsSecurity(parsed.hostCjs)
    }

    const addons = parsed.manifest.nativeAddons ?? []
    if (addons.length > 0) {
      if (!opts?.allowNativeAddons) {
        throw new Error('.deskp v2 安全拦截：插件声明了 nativeAddons 原生二进制，默认禁止导入')
      }
      const curPlatform = process.platform as 'win32' | 'darwin' | 'linux'
      const curArch = process.arch as 'x64' | 'arm64'
      for (const addon of addons) {
        if (!addon.platform.includes(curPlatform) || !addon.arch.includes(curArch)) {
          throw new Error(
            `.deskp v2 平台不匹配：nativeAddon "${addon.name}" 不支持 ${curPlatform}-${curArch}`
          )
        }
      }
    }

    return {
      ...parsed,
      assets: Object.keys(normalizedAssets).length > 0 ? normalizedAssets : undefined,
    }
  }

  // ---- .deskp 插件包导入 / 导出 ----
  async exportDeskp(pluginId: string): Promise<DeskpPackage> {
    const entry = this.plugins.get(pluginId)
    if (!entry) throw new Error(`Plugin not found: ${pluginId}`)
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify(entry.state.manifest) + entry.sourceTsx + (entry.hostJs ?? ''))
      .digest('hex')
    return {
      format: 'superagent-deskp-v1',
      exportedAt: Date.now(),
      manifest: entry.state.manifest,
      sourceTsx: entry.sourceTsx,
      hostJs: entry.hostJs,
      bundleJs: entry.bundleJs,
      sha256: hash,
    }
  }

  async exportDeskpV2(pluginId: string): Promise<DeskpBundleV2> {
    const entry = this.plugins.get(pluginId)
    if (!entry) throw new Error(`Plugin not found: ${pluginId}`)
    if (!entry.bundleJs) throw new Error(`Plugin "${pluginId}" has no compiled bundleJs`)
    const manifest: DeskpBundleV2['manifest'] = {
      ...entry.state.manifest,
      buildMode: entry.prebuilt ? 'prebuilt-bundle' : 'source-jit',
      engines: entry.state.manifest.engines ?? {
        superagent: `>=${this.ownerCtx.hostDeps.hostVersion ?? DEFAULT_HOST_VERSION} <1.0.0`,
        sdkProtocol: this.ownerCtx.hostDeps.sdkProtocolVersion ?? HOST_SDK_PROTOCOL_VERSION,
      },
    }
    const base = {
      manifest,
      bundleJs: entry.bundleJs,
      hostCjs: entry.hostCjs,
      assets: entry.assets,
      sourceTsx: entry.sourceTsx || undefined,
    }
    const sha256 = crypto.createHash('sha256').update(buildDeskpV2HashInput(base)).digest('hex')
    return {
      format: 'superagent-deskp-v2',
      exportedAt: Date.now(),
      ...base,
      sha256,
    }
  }

  async importDeskp(
    rawJson: string,
    opts?: { autoApprove?: boolean; allowNativeAddons?: boolean }
  ): Promise<PluginRuntimeState> {
    const raw = JSON.parse(rawJson) as { format?: string }
    if (raw?.format === 'superagent-deskp-v2') {
      const pkg = this.validateDeskpV2(raw, { allowNativeAddons: opts?.allowNativeAddons })

      // 步骤 4：对第三方预构建包发起交互式用户确认
      const autoApprove = Boolean(opts?.autoApprove || this.ownerCtx.hostDeps.autoGrantPermissions)
      if (!autoApprove) {
        const approved = await this.requestBundleImportApproval(pkg)
        if (!approved) {
          throw new Error(`用户拒绝导入预构建插件 "${pkg.manifest.id}"`)
        }
      }

      // 步骤 5：原子落盘 + patch 更新 + 挂载（prebuilt-bundle 模式零 JIT 编译！）
      const isPrebuilt = pkg.manifest.buildMode === 'prebuilt-bundle'
      let finalBundleJs = pkg.bundleJs
      if (!isPrebuilt) {
        if (!pkg.sourceTsx) {
          throw new Error('.deskp v2 source-jit 模式缺少 sourceTsx')
        }
        const compiled = await this.ownerCtx.jitCompiler.compilePlugin(pkg.manifest.id, pkg.sourceTsx)
        if (!compiled.ok || !compiled.code) {
          throw new Error(`.deskp v2 编译失败: ${compiled.errors.map((e) => e.message).join('; ')}`)
        }
        finalBundleJs = compiled.code
      }

      await this.ownerCtx.protocol.commitPluginToDisk(pkg.manifest.id, {
        manifest: pkg.manifest,
        sourceTsx: pkg.sourceTsx ?? '',
        bundleJs: finalBundleJs,
        hostCjs: pkg.hostCjs,
        assets: pkg.assets,
      })
      await this.ownerCtx.configPatch.setPluginEnabled(pkg.manifest.id, true, true)
      return this.registerPlugin({
        manifest: pkg.manifest,
        sourceTsx: pkg.sourceTsx ?? '',
        hostCjs: pkg.hostCjs,
        bundleJs: finalBundleJs,
        assets: pkg.assets,
        prebuilt: isPrebuilt,
        source: 'dynamic',
        enabled: true,
      })
    }

    // 原样保留旧版 .deskp v1（source-jit）路径
    const parsed = DeskpPackageSchema.parse(raw)
    const manifest = DeskPluginManifestSchema.parse(parsed.manifest) as DeskPluginManifest
    const expectedHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(parsed.manifest) + parsed.sourceTsx + (parsed.hostJs ?? ''))
      .digest('hex')
    if (parsed.sha256 && parsed.sha256 !== expectedHash) {
      throw new Error('.deskp 校验失败：SHA-256 摘要不匹配')
    }
    this.assertNotBuiltinOverride(manifest.id, manifest)
    const safeManifest: DeskPluginManifest = { ...manifest, builtin: false }
    const compiled = await this.ownerCtx.jitCompiler.compilePlugin(safeManifest.id, parsed.sourceTsx)
    if (!compiled.ok || !compiled.code) {
      throw new Error(`.deskp 编译失败: ${compiled.errors.map((e) => e.message).join('; ')}`)
    }
    await this.ownerCtx.protocol.commitPluginToDisk(safeManifest.id, {
      manifest: safeManifest,
      sourceTsx: parsed.sourceTsx,
      bundleJs: compiled.code,
      hostJs: parsed.hostJs,
    })
    await this.ownerCtx.configPatch.setPluginEnabled(safeManifest.id, true, true)
    return this.registerPlugin({
      manifest: safeManifest,
      sourceTsx: parsed.sourceTsx,
      hostJs: parsed.hostJs,
      bundleJs: compiled.code,
      source: 'dynamic',
      enabled: true,
    })
  }

  getFocusedTier2PluginForDisplay(displayId: string, primaryDisplayId: string): string | null {
    for (const [pluginId, entry] of this.plugins) {
      if (entry.state.manifest.edgeDock) continue
      const t2 = entry.tier2
      if (!t2 || !t2.visible || !t2.view) continue
      const entryDisplayId = t2.displayId ?? primaryDisplayId
      if (entryDisplayId !== displayId) continue
      const wc = t2.view.webContents
      if (!wc.isDestroyed() && wc.isFocused()) {
        return pluginId
      }
    }
    return null
  }

  isTier2PluginWebContentsFocused(pluginId: string): boolean {
    const wc = this.plugins.get(pluginId)?.tier2?.view?.webContents
    return Boolean(wc && !wc.isDestroyed() && wc.isFocused())
  }

  focusTier2PluginWebContents(pluginId: string): boolean {
    const t2 = this.plugins.get(pluginId)?.tier2
    const wc = t2?.view?.webContents
    if (!t2 || !t2.visible || !wc || wc.isDestroyed()) return false
    wc.focus()
    return true
  }
}
