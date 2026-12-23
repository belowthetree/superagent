import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DeskPluginManifestSchema,
  DeskpPackageSchema,
  SENSITIVE_PERMISSIONS,
  isValidPluginId,
  type DeskPluginManifest,
  type DeskpPackage,
  type PermissionDecision,
  type PermissionPromptRequest,
  type PluginPermission,
  type PluginRuntimeState,
  type ProcessHealthInfo,
  type ThemeTokens,
} from '@superagent/shared'
import '../types'

interface Tier2Runtime {
  view: Electron.WebContentsView | null
  worker: Electron.UtilityProcess | null
  lastPingSeq: number
  lastPongTs: number
  missedPings: number
  visible: boolean
  bounds: { x: number; y: number; width: number; height: number }
}

interface PluginEntry {
  state: PluginRuntimeState
  sourceTsx: string
  hostJs?: string
  bundleJs?: string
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
  [/^shell\./, 'shell.open'],
  [/^os\./, 'os.window'],
  [/^llm\./, 'llm.chat'],
  [/^bus\.publish/, 'bus.pub'],
  [/^bus\.subscribe/, 'bus.sub'],
]

export class SandboxHostService extends Service {
  static readonly provide = 'sandboxHost'
  static readonly inject = ['gateway', 'configPatch', 'protocol', 'jitCompiler', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly electronDeps: ElectronSandboxDeps
  private readonly plugins = new Map<string, PluginEntry>()
  private readonly pendingPermissions = new Map<
    string,
    { resolve: (decision: PermissionDecision) => void; timer: NodeJS.Timeout }
  >()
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
      for (const [, p] of this.pendingPermissions) {
        clearTimeout(p.timer)
        p.resolve('deny')
      }
      this.pendingPermissions.clear()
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
      (pluginId: string, bounds: { x: number; y: number; width: number; height: number }) =>
        this.mountTier2View(pluginId, bounds)
    )
    gw.expose(
      'sandbox.tier2.setBounds',
      (pluginId: string, bounds: { x: number; y: number; width: number; height: number }, visible: boolean) =>
        this.setTier2Bounds(pluginId, bounds, visible)
    )
    gw.expose('sandbox.tier2.unmount', (pluginId: string) => this.unmountTier2View(pluginId))
    gw.expose('sandbox.tier2.broadcastTheme', (tokens: ThemeTokens) => this.broadcastThemeToTier2(tokens))
    gw.expose('sandbox.tier2.pushProps', (pluginId: string, props: Record<string, unknown>) =>
      this.pushPropsToTier2(pluginId, props)
    )
    gw.expose('permission.respond', (requestId: string, decision: PermissionDecision) =>
      this.resolvePermissionPrompt(requestId, decision)
    )
    gw.expose('plugin.exportDeskp', (pluginId: string) => this.exportDeskp(pluginId))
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

  private startWatchdog(): void {
    if (this.watchdogState.timer) clearInterval(this.watchdogState.timer)
    this.watchdogState.timer = setInterval(() => {
      this.tickWatchdog()
    }, 1000)
    this.watchdogState.timer.unref?.()
  }

  tickWatchdog(): void {
    this.watchdogState.pingSeq += 1
    const seq = this.watchdogState.pingSeq
    const now = Date.now()

    for (const [id, entry] of this.plugins) {
      const t2 = entry.tier2
      if (!t2 || entry.state.status !== 'active') continue

      // Check ping response timeout (>= 3 missed pings / 3000ms)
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
          // ignore
        }
      }
      if (t2.worker) {
        try {
          t2.worker.postMessage({ type: 'ping', seq })
        } catch {
          // ignore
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
    bundleJs?: string
    source: 'builtin' | 'dynamic'
    enabled?: boolean
  }): Promise<PluginRuntimeState> {
    const manifest = DeskPluginManifestSchema.parse(input.manifest) as DeskPluginManifest
    let bundleJs = input.bundleJs

    if ((manifest.tier === 1 || manifest.tier === 2) && !bundleJs && input.sourceTsx) {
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
        this.plugins.set(manifest.id, {
          state: errState,
          sourceTsx: input.sourceTsx,
          hostJs: input.hostJs,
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
      })
    }

    const prev = this.plugins.get(manifest.id)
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
      bundleJs,
      oncePermissions: prev?.oncePermissions ?? new Set(),
      tier2: prev?.tier2,
      busUnsubs: prev?.busUnsubs ?? new Map(),
    }
    this.plugins.set(manifest.id, entry)
    this.broadcastPluginsUpdated()
    return state
  }

  async loadDynamicPluginsFromDisk(): Promise<void> {
    const dir = this.ownerCtx.configPatch.dynamicPluginsDir
    if (!fs.existsSync(dir)) return
    const merged = await this.ownerCtx.configPatch.getMerged()
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    for (const d of entries) {
      if (!d.isDirectory() || !isValidPluginId(d.name)) continue
      try {
        const loaded = await this.ownerCtx.protocol.loadDiskPlugin(d.name)
        if (!loaded) continue
        const cfg = merged.plugins[d.name]
        const enabled = cfg ? cfg.enabled : true
        await this.registerPlugin({
          manifest: loaded.manifest,
          sourceTsx: loaded.sourceTsx,
          hostJs: loaded.hostJs,
          bundleJs: loaded.bundleJs || undefined,
          source: 'dynamic',
          enabled,
        })
      } catch {
        // skip corrupted plugin folder; user can inspect in Recovery
      }
    }
  }

  async syncEnabledFromConfig(): Promise<void> {
    const seq = ++this.configSyncState.seq
    const merged = await this.ownerCtx.configPatch.getMerged()
    if (seq !== this.configSyncState.seq) return
    let changed = false
    for (const [id, entry] of this.plugins) {
      const cfg = merged.plugins[id]
      if (!cfg) continue
      const nextEnabled = Boolean(cfg.enabled)
      if (entry.state.enabled === nextEnabled) continue
      entry.state.enabled = nextEnabled
      if (!nextEnabled) {
        entry.state.status = 'disabled'
        if (entry.state.manifest.tier === 2) {
          this.terminateTier2Entry(entry)
        }
      } else if (entry.state.status !== 'circuit-broken') {
        entry.state.status = 'active'
      }
      changed = true
    }
    if (changed) {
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

  // ---- Permission Gate ----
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
    if (entry.state.manifest.builtin || this.ownerCtx.hostDeps.autoGrantPermissions) return true
    if (entry.oncePermissions.has(permission)) return true
    if (await this.ownerCtx.configPatch.hasPermissionGrant(pluginId, permission)) return true

    // Ask user via interactive permission modal
    const requestId = `perm-${Date.now()}-${Math.random().toString(16).slice(2)}`
    const prompt: PermissionPromptRequest = {
      requestId,
      pluginId,
      pluginName: entry.state.manifest.name,
      permission,
      detail,
    }
    this.ownerCtx.gateway.broadcast('permission:prompt', prompt)

    const decision = await new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(requestId)
        resolve('deny')
      }, 60000)
      this.pendingPermissions.set(requestId, { resolve, timer })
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
    pending.resolve(decision)
    return true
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
        throw new Error(`Permission denied for plugin "${pluginId}": requires "${perm}"`)
      }
    }

    // Route plugin-namespaced storage & scoped fs strictly to caller's pluginId!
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

  // ---- Tier 1 Backend (restricted node:vm) ----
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

  // ---- Tier 2 Frontend (WebContentsView) + Backend (utilityProcess) ----
  mountTier2View(pluginId: string, bounds: { x: number; y: number; width: number; height: number }): boolean {
    const entry = this.plugins.get(pluginId)
    if (!entry || entry.state.manifest.tier !== 2) return false
    if (entry.state.status === 'circuit-broken') return false

    const { WebContentsView } = this.electronDeps
    const desktopWin = this.ownerCtx.hostDeps.getDesktopWindow?.()
    if (!WebContentsView || !desktopWin || desktopWin.isDestroyed()) {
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
      }
    }

    const t2 = entry.tier2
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
      desktopWin.contentView.addChildView(view)

      const wc = view.webContents
      entry.state.pid = wc.getOSProcessId()
      wc.on('did-finish-load', () => {
        if (wc.isDestroyed()) return
        entry.state.pid = wc.getOSProcessId()
        const theme = this.ownerCtx.hostDeps.getCurrentTheme?.()
        if (theme) wc.send('sandbox:theme', theme)
        this.markMounted(pluginId)
      })
      wc.on('render-process-gone', (_ev, details) => {
        this.circuitBreak(pluginId, `渲染进程异常退出: ${details.reason}`)
      })
      wc.on('unresponsive', () => {
        this.circuitBreak(pluginId, '渲染进程无响应 (Unresponsive)')
      })

      t2.view = view
      t2.lastPongTs = Date.now()
      t2.missedPings = 0
      void wc.loadURL(`plugin://${pluginId}/index.html?v=${entry.state.bundleNonce}`)
    }

    // Spawn utilityProcess worker if plugin defines hostJs
    if (entry.hostJs && !t2.worker && this.electronDeps.utilityProcess && this.ownerCtx.hostDeps.tier2WorkerPath) {
      try {
        const worker = this.electronDeps.utilityProcess.fork(this.ownerCtx.hostDeps.tier2WorkerPath, [], {
          serviceName: `superagent-plugin-${pluginId}`,
        })
        t2.worker = worker
        worker.on('spawn', () => {
          entry.state.workerPid = worker.pid
          worker.postMessage({ type: 'init', pluginId, code: entry.hostJs })
          this.broadcastPluginsUpdated()
        })
        worker.on('message', (msg: { type?: string; topic?: string; payload?: unknown; error?: string }) => {
          if (msg?.type === 'pong') {
            this.recordTier2Pong(pluginId)
          } else if (msg?.type === 'bus:publish' && msg.topic) {
            if (entry.state.manifest.permissions.includes('bus.pub')) {
              this.ownerCtx.gateway.publishBus(msg.topic, msg.payload, pluginId)
            }
          } else if (msg?.type === 'error' && msg.error) {
            this.markError(pluginId, msg.error)
          }
        })
        worker.on('exit', (code) => {
          if (t2.worker === worker) t2.worker = null
          if (entry.state.status === 'active' && code !== 0) {
            this.circuitBreak(pluginId, `Tier 2 后端子进程异常退出 (exit ${code})`)
          }
        })
      } catch {
        // non-fatal if utilityProcess unavailable
      }
    }

    this.setTier2Bounds(pluginId, bounds, true)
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

  unmountTier2View(pluginId: string): void {
    const entry = this.plugins.get(pluginId)
    if (!entry?.tier2) return
    const desktopWin = this.ownerCtx.hostDeps.getDesktopWindow?.()
    if (entry.tier2.view) {
      try {
        if (desktopWin && !desktopWin.isDestroyed()) {
          desktopWin.contentView.removeChildView(entry.tier2.view)
        }
        if (!entry.tier2.view.webContents.isDestroyed()) {
          entry.tier2.view.webContents.close()
        }
      } catch {
        // ignore teardown errors
      }
      entry.tier2.view = null
    }
  }

  private terminateTier2Entry(entry: PluginEntry): void {
    const desktopWin = this.ownerCtx.hostDeps.getDesktopWindow?.()
    if (entry.tier2?.view) {
      try {
        if (desktopWin && !desktopWin.isDestroyed()) {
          desktopWin.contentView.removeChildView(entry.tier2.view)
        }
        if (!entry.tier2.view.webContents.isDestroyed()) {
          entry.tier2.view.webContents.forcefullyCrashRenderer?.()
          entry.tier2.view.webContents.close()
        }
      } catch {
        // ignore
      }
      entry.tier2.view = null
    }
    if (entry.tier2?.worker) {
      try {
        entry.tier2.worker.kill()
      } catch {
        // ignore
      }
      entry.tier2.worker = null
    }
    for (const unsub of entry.busUnsubs.values()) {
      unsub()
    }
    entry.busUnsubs.clear()
  }

  terminateAllTier2(): void {
    for (const entry of this.plugins.values()) {
      this.terminateTier2Entry(entry)
    }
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

  circuitBreak(pluginId: string, reason: string): boolean {
    const entry = this.plugins.get(pluginId)
    if (!entry) return false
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
   * Simulate a hung Tier 2 plugin (`while(true) {}`) for Phase 5 verification.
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
    // In headless/test environments without a live WebContentsView, register a simulated hung Tier 2 state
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
    entry.state.status = 'active'
    entry.state.enabled = true
    entry.state.circuitBrokenReason = undefined
    entry.state.lastError = undefined
    entry.state.bundleNonce += 1
    if (entry.tier2) {
      entry.tier2.lastPongTs = Date.now()
      entry.tier2.missedPings = 0
      if (entry.state.manifest.tier === 2) {
        this.mountTier2View(pluginId, entry.tier2.bounds)
      }
    }
    this.broadcastPluginsUpdated()
    return true
  }

  async destroyPlugin(pluginId: string): Promise<boolean> {
    const entry = this.plugins.get(pluginId)
    if (!entry) return false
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

  // ---- .deskp Package Import / Export ----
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

  async importDeskp(rawJson: string): Promise<PluginRuntimeState> {
    const parsed = DeskpPackageSchema.parse(JSON.parse(rawJson))
    const manifest = DeskPluginManifestSchema.parse(parsed.manifest) as DeskPluginManifest
    const expectedHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(parsed.manifest) + parsed.sourceTsx + (parsed.hostJs ?? ''))
      .digest('hex')
    if (parsed.sha256 && parsed.sha256 !== expectedHash) {
      throw new Error('.deskp 校验失败：SHA-256 摘要不匹配')
    }
    const compiled = await this.ownerCtx.jitCompiler.compilePlugin(manifest.id, parsed.sourceTsx)
    if (!compiled.ok || !compiled.code) {
      throw new Error(`.deskp 编译失败: ${compiled.errors.map((e) => e.message).join('; ')}`)
    }
    await this.ownerCtx.protocol.commitPluginToDisk(manifest.id, {
      manifest,
      sourceTsx: parsed.sourceTsx,
      bundleJs: compiled.code,
      hostJs: parsed.hostJs,
    })
    await this.ownerCtx.configPatch.setPluginEnabled(manifest.id, true, true)
    return this.registerPlugin({
      manifest,
      sourceTsx: parsed.sourceTsx,
      hostJs: parsed.hostJs,
      bundleJs: compiled.code,
      source: 'dynamic',
      enabled: true,
    })
  }
}
