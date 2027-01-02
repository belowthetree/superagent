import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import YAML from 'yaml'
import {
  DEFAULT_AGENT_CONFIG,
  DEFAULT_DWINDLE_CONFIG,
  DEFAULT_MONITORS_CONFIG,
  DEFAULT_NATIVE_SYSTEM_CONFIG,
  DEFAULT_REMOTE_BRIDGE_CONFIG,
  DEFAULT_SCENE_GRAPH,
  DEFAULT_VOICE_CONFIG,
  DEFAULT_WORKSPACE_DIR_NAME,
  SCENE_VERSION,
  SceneGraphSchema,
  isSmartOverlayMode,
  isValidPluginId,
  normalizeAppearanceConfig,
  normalizeDeckConfig,
  normalizeNativeSystemConfig,
  normalizeSmartOverlayConfig,
  normalizeTrayBackendMode,
  normalizeVoiceConfig,
  normalizeWindowRules,
  type AgentConfig,
  type DeskBundleConfig,
  type DeskPatchConfig,
  type LlmProviderConfig,
  type MergedDeskConfig,
  type MonitorsConfig,
  type PluginPermission,
  type RemoteBridgeConfig,
  type SceneGraph,
  type SmartOverlayConfigPatch,
} from '@superagent/shared'
import '../types'

const DEFAULT_BUNDLE: DeskBundleConfig = {
  version: 1,
  desktopAttach: 'manual',
  desktopLayerMode: 'bottom-lock',
  windowLayoutMode: 'agent-deck',
  floatingProcesses: ['ScreenClippingHost', 'SnippingTool', 'Taskmgr', 'CalculatorApp'],
  altTabTakeover: true,
  winDTakeover: true,
  taskbarMode: 'immersive',
  searchBackend: 'auto',
  trayBackend: 'proxy',
  osdTakeover: false,
  nativeSystem: { ...DEFAULT_NATIVE_SYSTEM_CONFIG },
  voice: { ...DEFAULT_VOICE_CONFIG },
  plugins: {
    'plugin-wallpaper': { enabled: true, config: { style: 'flat', showGridLines: false } },
    'plugin-statusbar': { enabled: true },
    'plugin-launcher': { enabled: true },
    'plugin-window-manager': { enabled: true },
    'plugin-window-switcher': { enabled: true },
    'plugin-focus-border': { enabled: true },
    'plugin-snap-preview': { enabled: true },
    'plugin-llm-router': { enabled: true },
    'plugin-agent': { enabled: true },
    'plugin-file-explorer': { enabled: true },
    'plugin-voice': { enabled: true },
  },
}

const DEFAULT_LLM_PROVIDERS: Record<string, Omit<LlmProviderConfig, 'hasApiKey'>> = {}

export async function writeAtomic(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  await fsp.writeFile(tmpPath, content, 'utf8')
  try {
    await fsp.rename(tmpPath, filePath)
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => undefined)
    throw err
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isLegacyOpenCodeAcpEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false
  if (entry.protocol !== 'acp') return false
  if (entry.command !== 'opencode') return false
  if (!Array.isArray(entry.args) || entry.args.length !== 1 || entry.args[0] !== 'acp') return false
  if (typeof entry.cwd === 'string' && entry.cwd.trim() !== '') return false
  if (entry.cwd !== undefined && typeof entry.cwd !== 'string') return false
  if (entry.env !== undefined && (!isPlainObject(entry.env) || Object.keys(entry.env).length > 0)) {
    return false
  }
  return true
}

function deepMerge<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue
    if (isPlainObject(v) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k] as Record<string, unknown>, v)
    } else {
      out[k] = v
    }
  }
  return out as T
}

function assertValidPerMonitorModes(monitors?: Partial<MonitorsConfig> | null): void {
  const perMonitor = monitors?.perMonitor
  if (!isPlainObject(perMonitor)) return
  for (const [displayKey, entry] of Object.entries(perMonitor)) {
    if (isPlainObject(entry) && isSmartOverlayMode(entry.windowLayoutMode as string | undefined)) {
      throw new Error(
        `Monitor "${displayKey}" cannot override windowLayoutMode to "smart-overlay"; smart-overlay is a global mode.`
      )
    }
  }
}

function sanitizeMonitorsConfig(monitors: MonitorsConfig): MonitorsConfig {
  const perMonitor = monitors.perMonitor
  if (!isPlainObject(perMonitor)) return { ...monitors, perMonitor: {} }
  let mutated = false
  const nextPerMonitor: MonitorsConfig['perMonitor'] = {}
  for (const [displayKey, entry] of Object.entries(perMonitor)) {
    if (!isPlainObject(entry)) {
      mutated = true
      continue
    }
    if (isSmartOverlayMode(entry.windowLayoutMode as string | undefined)) {
      mutated = true
      const rest = { ...entry }
      delete rest.windowLayoutMode
      if (Object.keys(rest).length > 0) {
        nextPerMonitor[displayKey] = rest
      }
    } else {
      nextPerMonitor[displayKey] = entry
    }
  }
  return mutated ? { ...monitors, perMonitor: nextPerMonitor } : monitors
}

export class ConfigPatchService extends Service {
  static readonly provide = 'configPatch'
  static readonly inject = ['gateway', 'hostDeps']

  readonly userdataDir: string
  readonly defaultWorkspaceDir: string
  readonly bundlePath: string
  readonly patchPath: string
  readonly patchBakPath: string
  readonly scenePath: string
  readonly dynamicPluginsDir: string
  readonly storageDir: string
  readonly scopedFsDir: string
  readonly permissionsPath: string

  private readonly ownerCtx: Context
  private readonly watchState: { watcher: fs.FSWatcher | null; debounce: NodeJS.Timeout | null; ignoreSelfUntil: number } = {
    watcher: null,
    debounce: null,
    ignoreSelfUntil: 0,
  }
  private readonly patchQueue: { tail: Promise<unknown> } = { tail: Promise.resolve() }
  private readonly sceneQueue: { tail: Promise<unknown> } = { tail: Promise.resolve() }
  private bundleCache: { mtimeMs: number; size: number; data: DeskBundleConfig } | null = null
  private patchCache: { mtimeMs: number; size: number; raw: string; data: DeskPatchConfig } | null = null
  private mergedCache: {
    bundleMtimeMs: number
    bundleSize: number
    patchMtimeMs: number
    patchSize: number
    data: MergedDeskConfig
  } | null = null
  private permissionsCache: {
    mtimeMs: number
    size: number
    exists: boolean
    data: Record<string, PluginPermission[]>
  } | null = null
  private readonly storageCache = new Map<string, Record<string, unknown>>()
  private readonly storageWriteStates = new Map<
    string,
    { dirty: boolean; inFlight: Promise<void> | null }
  >()

  constructor(ctx: Context) {
    super(ctx, 'configPatch')
    this.ownerCtx = ctx
    this.userdataDir = ctx.hostDeps.userdataDir
    this.defaultWorkspaceDir = path.join(this.userdataDir, DEFAULT_WORKSPACE_DIR_NAME)
    this.bundlePath = path.join(this.userdataDir, 'desk.bundle.yml')
    this.patchPath = path.join(this.userdataDir, 'desk.patch.yml')
    this.patchBakPath = path.join(this.userdataDir, 'desk.patch.yml.bak')
    this.scenePath = path.join(this.userdataDir, 'layout.scene.json')
    this.dynamicPluginsDir = path.join(this.userdataDir, 'dynamic-plugins')
    this.storageDir = path.join(this.userdataDir, 'storage')
    this.scopedFsDir = path.join(this.userdataDir, 'fs')
    this.permissionsPath = path.join(this.userdataDir, 'permissions.json')

    this.ensureDirsSync()
    this.registerRpcs()
    this.startWatcher()

    ctx.effect(() => () => {
      if (this.watchState.debounce) clearTimeout(this.watchState.debounce)
      this.watchState.watcher?.close()
      this.watchState.watcher = null
    }, 'config-patch:watcher')
  }

  private ensureDirsSync(): void {
    for (const d of [
      this.userdataDir,
      this.defaultWorkspaceDir,
      this.dynamicPluginsDir,
      this.storageDir,
      this.scopedFsDir,
    ]) {
      fs.mkdirSync(d, { recursive: true })
    }
    if (!fs.existsSync(this.bundlePath)) {
      fs.writeFileSync(this.bundlePath, YAML.stringify(DEFAULT_BUNDLE), 'utf8')
    }
    if (!fs.existsSync(this.patchPath)) {
      fs.writeFileSync(
        this.patchPath,
        '# User & AI incremental config overlay (overrides desk.bundle.yml)\nplugins: {}\n',
        'utf8'
      )
    }
    if (!fs.existsSync(this.scenePath)) {
      fs.writeFileSync(this.scenePath, JSON.stringify(DEFAULT_SCENE_GRAPH, null, 2), 'utf8')
    }
  }

  private startWatcher(): void {
    try {
      this.watchState.watcher = fs.watch(this.userdataDir, (_eventType, filename) => {
        if (!filename || path.basename(String(filename)) !== 'desk.patch.yml') return
        if (Date.now() < this.watchState.ignoreSelfUntil) return
        if (this.watchState.debounce) clearTimeout(this.watchState.debounce)
        this.watchState.debounce = setTimeout(() => {
          void this.getPatch()
            .then((patch) => {
              this.ownerCtx.emit('config:patch-changed', patch)
              this.ownerCtx.gateway.broadcast('config:patch-changed', patch)
            })
            .catch(() => {
              // 忽略格式错误的瞬时编辑
            })
        }, 180)
      })
    } catch {
      // 某些环境下可能不支持 fs.watch
    }
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('config.getMerged', () => this.getMerged())
    gw.expose('config.getPatch', () => this.getPatch())
    gw.expose('config.setPluginEnabled', (pluginId: string, enabled: boolean) =>
      this.setPluginEnabled(pluginId, enabled)
    )
    gw.expose('config.updatePluginConfig', (pluginId: string, cfg: Record<string, unknown>) =>
      this.updatePluginConfig(pluginId, cfg)
    )
    gw.expose('config.rollbackPatch', () => this.rollbackLastPatch())
    gw.expose('scene.load', () => this.loadScene())
    gw.expose('scene.save', (scene: SceneGraph) => this.saveScene(scene))
    gw.expose('storage.get', (pluginId: string, key: string) => this.storageGet(pluginId, key))
    gw.expose('storage.set', (pluginId: string, key: string, value: unknown) =>
      this.storageSet(pluginId, key, value)
    )
    gw.expose('storage.remove', (pluginId: string, key: string) => this.storageRemove(pluginId, key))
    gw.expose('storage.list', (pluginId: string) => this.storageList(pluginId))
    gw.expose('fs.read', (pluginId: string, relPath: string) => this.scopedFsRead(pluginId, relPath))
    gw.expose('fs.write', (pluginId: string, relPath: string, content: string) =>
      this.scopedFsWrite(pluginId, relPath, content)
    )
    gw.expose('fs.list', (pluginId: string, relDir?: string) => this.scopedFsList(pluginId, relDir))
  }

  async getBundle(): Promise<DeskBundleConfig> {
    try {
      const st = await fsp.stat(this.bundlePath)
      if (
        this.bundleCache &&
        this.bundleCache.mtimeMs === st.mtimeMs &&
        this.bundleCache.size === st.size
      ) {
        return structuredClone(this.bundleCache.data)
      }
      const raw = await fsp.readFile(this.bundlePath, 'utf8')
      const parsed = YAML.parse(raw)
      const data = !isPlainObject(parsed)
        ? { ...DEFAULT_BUNDLE }
        : (deepMerge(
            DEFAULT_BUNDLE as unknown as Record<string, unknown>,
            parsed
          ) as unknown as DeskBundleConfig)
      this.bundleCache = { mtimeMs: st.mtimeMs, size: st.size, data }
      return structuredClone(data)
    } catch {
      this.bundleCache = null
      this.mergedCache = null
      return { ...DEFAULT_BUNDLE }
    }
  }

  async getPatch(): Promise<DeskPatchConfig> {
    try {
      const st = await fsp.stat(this.patchPath)
      if (
        this.patchCache &&
        this.patchCache.mtimeMs === st.mtimeMs &&
        this.patchCache.size === st.size
      ) {
        return structuredClone(this.patchCache.data)
      }
      const raw = await fsp.readFile(this.patchPath, 'utf8')
      const parsed = YAML.parse(raw)
      const data = isPlainObject(parsed) ? (parsed as DeskPatchConfig) : { plugins: {} }
      this.patchCache = { mtimeMs: st.mtimeMs, size: st.size, raw, data }
      return structuredClone(data)
    } catch {
      this.patchCache = null
      this.mergedCache = null
      return { plugins: {} }
    }
  }

  async getMerged(): Promise<MergedDeskConfig> {
    const bundle = await this.getBundle()
    const patch = await this.getPatch()
    if (
      this.mergedCache &&
      this.bundleCache &&
      this.patchCache &&
      this.mergedCache.bundleMtimeMs === this.bundleCache.mtimeMs &&
      this.mergedCache.bundleSize === this.bundleCache.size &&
      this.mergedCache.patchMtimeMs === this.patchCache.mtimeMs &&
      this.mergedCache.patchSize === this.patchCache.size
    ) {
      return structuredClone(this.mergedCache.data)
    }
    const pluginsMerged: MergedDeskConfig['plugins'] = {}

    for (const [id, entry] of Object.entries(bundle.plugins ?? {})) {
      pluginsMerged[id] = {
        enabled: Boolean(entry.enabled),
        config: entry.config ? { ...entry.config } : undefined,
        dynamic: false,
      }
    }

    for (const [id, entry] of Object.entries(patch.plugins ?? {})) {
      const prev = pluginsMerged[id] ?? { enabled: true, dynamic: Boolean(entry.dynamic) }
      pluginsMerged[id] = {
        enabled: entry.enabled !== undefined ? Boolean(entry.enabled) : prev.enabled,
        config: entry.config
          ? deepMerge(prev.config ?? {}, entry.config)
          : prev.config,
        dynamic: entry.dynamic !== undefined ? Boolean(entry.dynamic) : prev.dynamic,
      }
    }

    const rawLlmProviders = deepMerge(
      DEFAULT_LLM_PROVIDERS as unknown as Record<string, unknown>,
      (patch.llmProviders ?? {}) as Record<string, unknown>
    ) as Record<string, Omit<LlmProviderConfig, 'hasApiKey'>>
    const llmProviders: Record<string, Omit<LlmProviderConfig, 'hasApiKey'>> = {}
    for (const [id, entry] of Object.entries(rawLlmProviders)) {
      if (!entry || id === 'mock-demo' || (entry as { provider?: string }).provider === 'mock-demo') {
        continue
      }
      llmProviders[id] = entry
    }

    const monitors = sanitizeMonitorsConfig(
      deepMerge(
        deepMerge(
          {
            ...DEFAULT_MONITORS_CONFIG,
            perMonitor: { ...DEFAULT_MONITORS_CONFIG.perMonitor },
          } as unknown as Record<string, unknown>,
          (bundle.monitors ?? {}) as Record<string, unknown>
        ),
        (patch.monitors ?? {}) as Record<string, unknown>
      ) as unknown as MonitorsConfig
    )

    const agent = deepMerge(
      deepMerge(
        structuredClone(DEFAULT_AGENT_CONFIG) as unknown as Record<string, unknown>,
        (bundle.agent ?? {}) as Record<string, unknown>
      ),
      (patch.agent ?? {}) as Record<string, unknown>
    ) as unknown as AgentConfig

    const remoteBridge = deepMerge(
      deepMerge(
        structuredClone(DEFAULT_REMOTE_BRIDGE_CONFIG) as unknown as Record<string, unknown>,
        (bundle.remoteBridge ?? {}) as Record<string, unknown>
      ),
      (patch.remoteBridge ?? {}) as Record<string, unknown>
    ) as unknown as RemoteBridgeConfig

    const legacyOpenCode = agent.externalRuntimes?.['opencode-acp']
    if (legacyOpenCode && isLegacyOpenCodeAcpEntry(legacyOpenCode) && agent.externalRuntimes?.opencode) {
      const patchOpencode = (patch.agent?.externalRuntimes as Record<string, unknown> | undefined)?.opencode
      if (patchOpencode === undefined && legacyOpenCode.enabled) {
        agent.externalRuntimes.opencode.enabled = true
      }
      delete agent.externalRuntimes['opencode-acp']
      if (
        agent.agents?.searchAgent?.providerKind === 'acp' &&
        agent.agents.searchAgent.providerId === 'opencode-acp'
      ) {
        agent.agents.searchAgent.providerId = 'opencode'
      }
      if (Array.isArray(agent.agents?.subagents)) {
        agent.agents.subagents = agent.agents.subagents.map((s) =>
          s && s.providerKind === 'acp' && s.providerId === 'opencode-acp'
            ? { ...s, providerId: 'opencode' }
            : s
        )
      }
    }

    if (
      agent.agents?.searchAgent?.providerKind === 'llm' &&
      agent.agents.searchAgent.providerId === 'mock-demo'
    ) {
      agent.agents.searchAgent = {
        ...agent.agents.searchAgent,
        providerId: '',
        modelId: '',
      }
    }

    const patchActiveId =
      patch.activeLlmProvider && patch.activeLlmProvider !== 'mock-demo'
        ? patch.activeLlmProvider
        : ''
    const firstEnabledLlmId =
      Object.values(llmProviders).find((p) => p.enabled !== false)?.id ?? ''
    const activeLlmProvider =
      patchActiveId && llmProviders[patchActiveId] ? patchActiveId : firstEnabledLlmId

    const deck = normalizeDeckConfig({
      ...(bundle.deck ?? {}),
      ...(patch.deck ?? {}),
    })
    const rawSmartOverlay = deepMerge(
      (bundle.smartOverlay ?? {}) as Record<string, unknown>,
      (patch.smartOverlay ?? {}) as Record<string, unknown>
    ) as SmartOverlayConfigPatch

    const merged: MergedDeskConfig = {
      version: bundle.version ?? 1,
      desktopAttach: patch.desktopAttach ?? bundle.desktopAttach ?? 'manual',
      desktopLayerMode: patch.desktopLayerMode ?? bundle.desktopLayerMode ?? 'bottom-lock',
      windowLayoutMode: patch.windowLayoutMode ?? bundle.windowLayoutMode ?? 'agent-deck',
      dwindle: {
        ...DEFAULT_DWINDLE_CONFIG,
        ...(bundle.dwindle ?? {}),
        ...(patch.dwindle ?? {}),
      },
      deck,
      smartOverlay: normalizeSmartOverlayConfig(rawSmartOverlay, deck.pagerSide),
      floatingProcesses: patch.floatingProcesses ?? bundle.floatingProcesses ?? ['ScreenClippingHost', 'SnippingTool', 'Taskmgr', 'CalculatorApp'],
      windowRules: normalizeWindowRules(bundle.windowRules, patch.windowRules),
      altTabTakeover: patch.altTabTakeover ?? bundle.altTabTakeover ?? true,
      winDTakeover: patch.winDTakeover ?? bundle.winDTakeover ?? true,
      taskbarMode: patch.taskbarMode ?? bundle.taskbarMode ?? 'immersive',
      searchBackend: patch.searchBackend ?? bundle.searchBackend ?? 'auto',
      trayBackend: normalizeTrayBackendMode(patch.trayBackend ?? bundle.trayBackend ?? 'proxy'),
      osdTakeover: patch.osdTakeover ?? bundle.osdTakeover ?? false,
      nativeSystem: normalizeNativeSystemConfig({
        ...(bundle.nativeSystem ?? {}),
        ...(patch.nativeSystem ?? {}),
      }),
      activeLlmProvider,
      llmProviders,
      monitors,
      appearance: normalizeAppearanceConfig({
        ...(bundle.appearance ?? {}),
        ...(patch.appearance ?? {}),
      }),
      agent,
      voice: normalizeVoiceConfig({
        ...(bundle.voice ?? {}),
        ...(patch.voice ?? {}),
      }),
      remoteBridge,
      plugins: pluginsMerged,
    }
    if (this.bundleCache && this.patchCache) {
      this.mergedCache = {
        bundleMtimeMs: this.bundleCache.mtimeMs,
        bundleSize: this.bundleCache.size,
        patchMtimeMs: this.patchCache.mtimeMs,
        patchSize: this.patchCache.size,
        data: merged,
      }
    }
    return structuredClone(merged)
  }

  async applyPatch(updater: (current: DeskPatchConfig) => DeskPatchConfig): Promise<DeskPatchConfig> {
    const run = async (): Promise<DeskPatchConfig> => {
      const current = await this.getPatch()
      const next = updater(structuredClone(current))
      assertValidPerMonitorModes(next.monitors)
      // 覆盖前先备份上一个 patch（优先复用内存中的原始文本，避免二次读盘）
      if (this.patchCache?.raw !== undefined) {
        await writeAtomic(this.patchBakPath, this.patchCache.raw)
      } else if (fs.existsSync(this.patchPath)) {
        const prevRaw = await fsp.readFile(this.patchPath, 'utf8')
        await writeAtomic(this.patchBakPath, prevRaw)
      }
      const yamlText = `# superagent incremental config patch\n${YAML.stringify(next)}`
      this.watchState.ignoreSelfUntil = Date.now() + 500
      await writeAtomic(this.patchPath, yamlText)
      this.mergedCache = null
      try {
        const st = await fsp.stat(this.patchPath)
        this.patchCache = {
          mtimeMs: st.mtimeMs,
          size: st.size,
          raw: yamlText,
          data: structuredClone(next),
        }
      } catch {
        this.patchCache = null
      }
      this.ownerCtx.emit('config:patch-changed', next)
      this.ownerCtx.gateway.broadcast('config:patch-changed', next)
      return next
    }
    const nextTask = this.patchQueue.tail.then(run, run)
    this.patchQueue.tail = nextTask.then(() => undefined, () => undefined)
    return nextTask
  }

  async rollbackLastPatch(): Promise<boolean> {
    if (!fs.existsSync(this.patchBakPath)) return false
    const bakRaw = await fsp.readFile(this.patchBakPath, 'utf8')
    this.watchState.ignoreSelfUntil = Date.now() + 500
    await writeAtomic(this.patchPath, bakRaw)
    this.patchCache = null
    this.mergedCache = null
    const restored = await this.getPatch()
    this.ownerCtx.emit('config:patch-changed', restored)
    this.ownerCtx.gateway.broadcast('config:patch-changed', restored)
    return true
  }

  async setPluginEnabled(pluginId: string, enabled: boolean, dynamic?: boolean): Promise<DeskPatchConfig> {
    return this.applyPatch((p) => {
      p.plugins ??= {}
      p.plugins[pluginId] = {
        ...(p.plugins[pluginId] ?? {}),
        enabled,
        ...(dynamic !== undefined ? { dynamic } : {}),
      }
      return p
    })
  }

  async removePluginFromPatch(pluginId: string): Promise<DeskPatchConfig> {
    return this.applyPatch((p) => {
      if (p.plugins && pluginId in p.plugins) {
        delete p.plugins[pluginId]
      }
      return p
    })
  }

  async updatePluginConfig(pluginId: string, cfg: Record<string, unknown>): Promise<DeskPatchConfig> {
    return this.applyPatch((p) => {
      p.plugins ??= {}
      const prev = p.plugins[pluginId] ?? {}
      p.plugins[pluginId] = {
        ...prev,
        config: deepMerge(prev.config ?? {}, cfg),
      }
      return p
    })
  }

  /**
   * 场景迁移是单向的（`SCENE_VERSION` 只升不降）：`loadScene()` 在内存里完成迁移后，
   * 下一次 `saveScene()` 就会把迁移结果写回磁盘，旧版本文件随之不可恢复。
   * 因此首次读入「旧版本 / 校验失败」的场景时，先把磁盘原文留一份备份，供人工回滚
   * （docs/18-界面视觉统一与扁平化改造方案.md §7）。
   */
  private async backupSceneOnce(suffix: string, raw: string): Promise<void> {
    const backupPath = path.join(this.userdataDir, `layout.scene.${suffix}.bak.json`)
    try {
      if (fs.existsSync(backupPath)) return
      await writeAtomic(backupPath, raw)
    } catch {
      // 备份失败不应阻塞启动
    }
  }

  async loadScene(): Promise<SceneGraph> {
    let raw: string
    let parsed: unknown
    try {
      raw = await fsp.readFile(this.scenePath, 'utf8')
      parsed = JSON.parse(raw)
    } catch {
      // 读取或解析失败：兜底回退到默认配置
      return structuredClone(DEFAULT_SCENE_GRAPH)
    }

    const version = isPlainObject(parsed) && typeof parsed.version === 'number' ? parsed.version : 1
    let backedUp = false
    if (version < SCENE_VERSION) {
      await this.backupSceneOnce(`v${version}`, raw)
      backedUp = true
    }

    const checked = SceneGraphSchema.safeParse(parsed)
    if (checked.success) return checked.data

    // 校验失败会回退到默认场景并可能在后续保存时覆盖用户文件，同样先留一份原文备份
    // （已经按旧版本号备份过就不再重复留底）。
    if (!backedUp) await this.backupSceneOnce('invalid', raw)
    return structuredClone(DEFAULT_SCENE_GRAPH)
  }

  async saveScene(scene: SceneGraph): Promise<SceneGraph> {
    const validated = SceneGraphSchema.parse(scene)
    const run = async (): Promise<SceneGraph> => {
      await writeAtomic(this.scenePath, JSON.stringify(validated, null, 2))
      // 广播以保持每个显示器的 desktopWindow 同步（微件增删改与跨屏移动）。
      this.ownerCtx.gateway.broadcast('scene:updated', validated)
      this.ownerCtx.emit('scene:saved', validated)
      return validated
    }
    const nextTask = this.sceneQueue.tail.then(run, run)
    this.sceneQueue.tail = nextTask.then(() => undefined, () => undefined)
    return nextTask
  }

  // ---- 按插件隔离的 KV 存储 ----
  private getStorageFile(pluginId: string): string {
    if (!isValidPluginId(pluginId)) throw new Error(`Invalid pluginId: ${pluginId}`)
    return path.join(this.storageDir, `${pluginId}.json`)
  }

  private async readStorageMap(pluginId: string): Promise<Record<string, unknown>> {
    const file = this.getStorageFile(pluginId)
    const cached = this.storageCache.get(pluginId)
    if (cached) return cached
    try {
      const raw = await fsp.readFile(file, 'utf8')
      const data = JSON.parse(raw)
      const map = isPlainObject(data) ? data : {}
      this.storageCache.set(pluginId, map)
      return map
    } catch {
      const empty: Record<string, unknown> = {}
      this.storageCache.set(pluginId, empty)
      return empty
    }
  }

  private flushStorageMap(pluginId: string): Promise<void> {
    const file = this.getStorageFile(pluginId)
    let state = this.storageWriteStates.get(pluginId)
    if (!state) {
      state = { dirty: false, inFlight: null }
      this.storageWriteStates.set(pluginId, state)
    }
    state.dirty = true
    if (state.inFlight) {
      return state.inFlight
    }
    const drain = (async () => {
      while (state!.dirty) {
        state!.dirty = false
        const current = this.storageCache.get(pluginId) ?? {}
        await writeAtomic(file, JSON.stringify(current, null, 2))
      }
    })().finally(() => {
      if (state!.inFlight === drain) {
        state!.inFlight = null
      }
    })
    state.inFlight = drain
    return drain
  }

  private cloneStorageValue<T>(value: T): T {
    if (value === null || typeof value !== 'object') return value
    try {
      return structuredClone(value)
    } catch {
      return JSON.parse(JSON.stringify(value)) as T
    }
  }

  async storageGet(pluginId: string, key: string): Promise<unknown> {
    const map = await this.readStorageMap(pluginId)
    return this.cloneStorageValue(map[key])
  }

  async storageSet(pluginId: string, key: string, value: unknown): Promise<void> {
    const map = await this.readStorageMap(pluginId)
    map[key] = this.cloneStorageValue(value)
    await this.flushStorageMap(pluginId)
  }

  async storageRemove(pluginId: string, key: string): Promise<void> {
    const map = await this.readStorageMap(pluginId)
    delete map[key]
    await this.flushStorageMap(pluginId)
  }

  async storageList(pluginId: string): Promise<string[]> {
    const map = await this.readStorageMap(pluginId)
    return Object.keys(map)
  }

  // ---- 受限文件系统（严格限制在 userdata/fs/<pluginId> 目录内） ----
  private resolveScopedPath(pluginId: string, relPath = '.'): string {
    if (!isValidPluginId(pluginId)) throw new Error(`Invalid pluginId: ${pluginId}`)
    const root = path.resolve(this.scopedFsDir, pluginId)
    const target = path.resolve(root, relPath)
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new Error(`Path escapes plugin sandbox: ${relPath}`)
    }
    return target
  }

  async scopedFsRead(pluginId: string, relPath: string): Promise<string> {
    const target = this.resolveScopedPath(pluginId, relPath)
    return fsp.readFile(target, 'utf8')
  }

  async scopedFsWrite(pluginId: string, relPath: string, content: string): Promise<void> {
    const target = this.resolveScopedPath(pluginId, relPath)
    await writeAtomic(target, content)
  }

  async scopedFsList(pluginId: string, relDir = '.'): Promise<string[]> {
    const target = this.resolveScopedPath(pluginId, relDir)
    await fsp.mkdir(target, { recursive: true })
    return fsp.readdir(target)
  }

  // ---- 持久化权限授权 ----
  async getGrantedPermissions(): Promise<Record<string, PluginPermission[]>> {
    try {
      const st = await fsp.stat(this.permissionsPath)
      if (
        this.permissionsCache &&
        this.permissionsCache.exists &&
        this.permissionsCache.mtimeMs === st.mtimeMs &&
        this.permissionsCache.size === st.size
      ) {
        return structuredClone(this.permissionsCache.data)
      }
      const raw = await fsp.readFile(this.permissionsPath, 'utf8')
      const parsed = JSON.parse(raw)
      const data = isPlainObject(parsed) ? (parsed as Record<string, PluginPermission[]>) : {}
      this.permissionsCache = { exists: true, mtimeMs: st.mtimeMs, size: st.size, data }
      return structuredClone(data)
    } catch {
      this.permissionsCache = { exists: false, mtimeMs: 0, size: 0, data: {} }
      return {}
    }
  }

  async grantPermission(pluginId: string, permission: PluginPermission): Promise<void> {
    const map = await this.getGrantedPermissions()
    const list = new Set<PluginPermission>(map[pluginId] ?? [])
    list.add(permission)
    map[pluginId] = Array.from(list)
    await writeAtomic(this.permissionsPath, JSON.stringify(map, null, 2))
    try {
      const st = await fsp.stat(this.permissionsPath)
      this.permissionsCache = {
        exists: true,
        mtimeMs: st.mtimeMs,
        size: st.size,
        data: structuredClone(map),
      }
    } catch {
      this.permissionsCache = null
    }
  }

  async hasPermissionGrant(pluginId: string, permission: PluginPermission): Promise<boolean> {
    if (this.permissionsCache) {
      try {
        const st = await fsp.stat(this.permissionsPath)
        if (
          this.permissionsCache.exists &&
          this.permissionsCache.mtimeMs === st.mtimeMs &&
          this.permissionsCache.size === st.size
        ) {
          return Boolean(this.permissionsCache.data[pluginId]?.includes(permission))
        }
      } catch {
        if (!this.permissionsCache.exists) return false
      }
    }
    const map = await this.getGrantedPermissions()
    return Boolean(map[pluginId]?.includes(permission))
  }
}
