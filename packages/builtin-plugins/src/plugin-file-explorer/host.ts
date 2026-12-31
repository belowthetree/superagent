import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_EXPLORER_CONFIG,
  dipToPhysicalPoint,
  getParentDirPath,
  isValidEntryName,
  isWindowsStylePath,
  normalizeExplorerConfig,
  normalizeFsPath,
  resolveNativeBackendMode,
  toFsPathKey,
  type ExplorerConfig,
  type ExplorerDirListing,
  type ExplorerDrivesResponse,
  type ExplorerEntry,
  type ExplorerPreviewResult,
  type ExplorerQuickPlace,
} from '@superagent/shared'
import { resolveUnpackedPath } from '@superagent/host-kernel'

const execFileAsync = promisify(execFile)

const PLUGIN_ID = 'plugin-file-explorer'
const DIR_CACHE_MAX = 64
const DIR_CACHE_TTL_MS = 5_000
const MAX_DIR_ENTRIES = 1_500
const STAT_CONCURRENCY = 4
const TEXT_PREVIEW_BYTES = 64 * 1024
const BINARY_SNIFF_BYTES = 4 * 1024
const MAX_UNKNOWN_TEXT_SIZE = 512 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_MEDIA_BYTES = 12 * 1024 * 1024

const TEXT_EXTENSIONS = new Set([
  '.txt', '.log', '.cfg', '.conf', '.ini', '.env', '.gitignore', '.gitattributes',
  '.editorconfig', '.csv', '.tsv', '.xml', '.html', '.htm', '.css', '.scss',
  '.less', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.json',
  '.jsonc', '.json5', '.yml', '.yaml', '.toml', '.rs', '.go', '.py', '.pyi', '.java',
  '.kt', '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.rb', '.php', '.sh', '.bash',
  '.zsh', '.ps1', '.bat', '.cmd', '.sql', '.graphql', '.vue', '.svelte', '.astro',
  '.makefile', '.dockerfile', '.cmake', '.lua', '.swift', '.dart', '.zig', '.r',
])

const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx', '.markdown'])

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
}

const AUDIO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
}

const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.jsonc': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.hpp': 'cpp',
  '.java': 'java',
  '.kt': 'kotlin',
  '.cs': 'csharp',
  '.sh': 'bash',
  '.ps1': 'powershell',
  '.bat': 'batch',
  '.cmd': 'batch',
  '.sql': 'sql',
  '.md': 'markdown',
  '.mdx': 'markdown',
}

const SPECIAL_TEXT_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'readme',
  'changelog',
  '.gitignore',
  '.env',
  '.npmrc',
  '.rgignore',
])

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

function isHiddenName(name: string): boolean {
  return name.startsWith('.')
}

function hasNullByte(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_SNIFF_BYTES)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function friendlyFsError(err: unknown): string {
  const code = (err as { code?: string })?.code
  if (code === 'EACCES' || code === 'EPERM') return '无权限访问此目录或文件'
  if (code === 'ENOENT') return '路径不存在或已被移除'
  if (code === 'ENOTDIR') return '目标不是有效的文件夹'
  if (code === 'EBUSY') return '文件正被其他程序占用'
  return err instanceof Error ? err.message : String(err)
}

interface DirCacheEntry {
  ts: number
  listing: ExplorerDirListing
}

/**
 * 面向智能优先模式的独立文件浏览器宿主服务（`ctx.explorer`）。
 * 负责 Win32 磁盘与目录异步列举、短 TTL LRU 缓存、多格式安全只读预览及轻量文件操作。
 */
export class FileExplorerService extends Service {
  static readonly provide = 'explorer'
  static readonly inject = ['gateway', 'configPatch', 'osBridge', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly dirCache = new Map<string, DirCacheEntry>()
  private fileClipboard: { effect: 'copy' | 'cut'; paths: string[] } | null = null
  private nativeClipboardSynced = false
  private readonly state: { config: ExplorerConfig } = {
    config: { ...DEFAULT_EXPLORER_CONFIG },
  }

  constructor(ctx: Context, initialConfig?: Partial<ExplorerConfig>) {
    super(ctx, 'explorer')
    this.ownerCtx = ctx
    this.state.config = normalizeExplorerConfig(initialConfig)
    this.registerRpcs()
    void this.hydrateRememberedDir(Boolean(initialConfig?.lastDirPath))
  }

  private async hydrateRememberedDir(hasExplicitInitialDir: boolean): Promise<void> {
    try {
      const saved = await this.ownerCtx.configPatch.storageGet(PLUGIN_ID, 'lastDirPath')
      if (typeof saved !== 'string' || !saved.trim()) return
      const norm = normalizeFsPath(saved)
      if (!norm) return
      if (!hasExplicitInitialDir || !this.state.config.lastDirPath) {
        this.state.config = { ...this.state.config, lastDirPath: norm }
      }
    } catch {
      // 忽略首次读取异常
    }
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('explorer.toggle', (displayId?: string) => this.toggle(displayId))
    gw.expose('explorer.open', (targetPath?: string, displayId?: string) =>
      this.open(targetPath, displayId)
    )
    gw.expose('explorer.close', (opts?: { immediate?: boolean; restoreFocus?: boolean }) => {
      this.close(opts)
      return { ok: true }
    })
    gw.expose('explorer.notifyReady', () => this.notifyReady())
    gw.expose('explorer.getState', (opts?: { consumePending?: boolean }) => this.getState(opts))
    gw.expose('explorer.rememberDir', (dirPath: string) => this.rememberDir(dirPath))
    gw.expose('explorer.updateConfig', (partial: Partial<ExplorerConfig>) =>
      this.updateConfig(partial)
    )
    gw.expose('explorer.listDrives', () => this.listDrives())
    gw.expose(
      'explorer.listDir',
      (
        dirPath: string,
        opts?: { bypassCache?: boolean; showHidden?: boolean; maxEntries?: number }
      ) => this.listDir(dirPath, opts)
    )
    gw.expose('explorer.previewFile', (filePath: string) => this.previewFile(filePath))
    gw.expose('explorer.openFile', (targetPath: string) => this.openFile(targetPath))
    gw.expose('explorer.revealInSystem', (targetPath: string) => this.revealInSystem(targetPath))
    gw.expose('explorer.mkdir', (parentDir: string, name: string) => this.mkdir(parentDir, name))
    gw.expose('explorer.createFile', (parentDir: string, name: string) =>
      this.createFile(parentDir, name)
    )
    gw.expose('explorer.rename', (oldPath: string, newName: string) => this.rename(oldPath, newName))
    gw.expose('explorer.trash', (targetPath: string) => this.trash(targetPath))
    gw.expose('explorer.setFileClipboard', (effect: 'copy' | 'cut', paths: string[]) =>
      this.setFileClipboard(effect, paths)
    )
    gw.expose('explorer.getFileClipboard', () => this.getFileClipboard())
    gw.expose('explorer.pasteFiles', (targetDir: string) => this.pasteFiles(targetDir))
    gw.expose('explorer.openWith', (targetPath: string) => this.openWith(targetPath))
    gw.expose('explorer.openInTerminal', (dirPath: string) => this.openInTerminal(dirPath))
    gw.expose('explorer.compressToZip', (targetPaths: string[]) => this.compressToZip(targetPaths))
    gw.expose('explorer.extractZip', (zipPath: string) => this.extractZip(zipPath))
    gw.expose('explorer.showProperties', (targetPath: string) => this.showProperties(targetPath))
    gw.expose(
      'explorer.showNativeContextMenu',
      (opts: {
        kind: 'entry' | 'background'
        path: string
        screenX: number
        screenY: number
      }) => this.showNativeContextMenu(opts)
    )
  }

  private isNativeShellBlocked(): boolean {
    const deps = this.ownerCtx.hostDeps
    if (process.platform !== 'win32') return true
    if (deps.isSmokeTest || deps.isLivenessTest || deps.disableWin32Mutations) return true
    if (deps.allowWin32Mutations) return false
    return Boolean(process.env.VITEST || process.env.VITEST_WORKER_ID)
  }

  private getShellContextCommand(): { exe: string; prefixArgs: string[] } | null {
    if (this.isNativeShellBlocked()) return null
    const nativeDir = path.join(this.ownerCtx.hostDeps.repoRoot, 'out', 'native')
    const nativeCoreExe = resolveUnpackedPath(
      this.ownerCtx.hostDeps.nativeCorePath ?? path.join(nativeDir, 'sa-native-core.exe')
    )
    const legacyExe = resolveUnpackedPath(path.join(nativeDir, 'sa-shell-context.exe'))
    const backendMode = this.ownerCtx.hostDeps.nativeBackendMode ?? resolveNativeBackendMode()
    if ((backendMode === 'rust' || !fs.existsSync(legacyExe)) && fs.existsSync(nativeCoreExe)) {
      return { exe: nativeCoreExe, prefixArgs: ['--shell-context'] }
    }
    if (fs.existsSync(legacyExe)) {
      return { exe: legacyExe, prefixArgs: [] }
    }
    return null
  }

  private async resolveNonCollidingPath(
    dirPath: string,
    baseName: string,
    isDir: boolean,
    mode: 'copy' | 'zip' | 'extract'
  ): Promise<string> {
    const exists = (p: string): Promise<boolean> =>
      fsp
        .access(p)
        .then(() => true)
        .catch(() => false)

    if (mode === 'zip') {
      const stem = baseName.replace(/\.zip$/i, '') || 'archive'
      const first = normalizeFsPath(path.join(dirPath, `${stem}.zip`))
      if (!(await exists(first))) return first
      for (let i = 2; i < 1000; i++) {
        const candidate = normalizeFsPath(path.join(dirPath, `${stem} (${i}).zip`))
        if (!(await exists(candidate))) return candidate
      }
      return normalizeFsPath(path.join(dirPath, `${stem}-${Date.now()}.zip`))
    }

    if (mode === 'extract') {
      const stem = baseName || 'extracted'
      const first = normalizeFsPath(path.join(dirPath, stem))
      if (!(await exists(first))) return first
      for (let i = 2; i < 1000; i++) {
        const candidate = normalizeFsPath(path.join(dirPath, `${stem} (${i})`))
        if (!(await exists(candidate))) return candidate
      }
      return normalizeFsPath(path.join(dirPath, `${stem}-${Date.now()}`))
    }

    const first = normalizeFsPath(path.join(dirPath, baseName))
    if (!(await exists(first))) return first
    const locale = this.ownerCtx.hostDeps.getEffectiveLocale?.() ?? 'zh-CN'
    const copyWord = locale === 'en-US' ? 'Copy' : '副本'
    const ext = isDir ? '' : path.extname(baseName)
    const stem = isDir ? baseName : baseName.slice(0, baseName.length - ext.length)
    const copyCandidate = normalizeFsPath(path.join(dirPath, `${stem} - ${copyWord}${ext}`))
    if (!(await exists(copyCandidate))) return copyCandidate
    for (let i = 2; i < 1000; i++) {
      const candidate = normalizeFsPath(path.join(dirPath, `${stem} - ${copyWord} (${i})${ext}`))
      if (!(await exists(candidate))) return candidate
    }
    return normalizeFsPath(path.join(dirPath, `${stem} - ${Date.now()}${ext}`))
  }

  toggle(displayId?: string): boolean {
    return this.ownerCtx.hostDeps.toggleExplorerDeck?.(displayId) ?? false
  }

  notifyReady(): boolean {
    return this.ownerCtx.hostDeps.notifyExplorerReady?.() ?? false
  }

  open(targetPath?: string, displayId?: string): boolean {
    if (targetPath && typeof targetPath === 'string') {
      const norm = normalizeFsPath(targetPath)
      if (norm) {
        void this.rememberDir(norm)
      }
    }
    return this.ownerCtx.hostDeps.openExplorerDeck?.(targetPath, displayId) ?? false
  }

  close(opts?: { immediate?: boolean; restoreFocus?: boolean }): void {
    this.ownerCtx.hostDeps.closeExplorerDeck?.(opts)
  }

  getState(opts?: { consumePending?: boolean }): {
    open: boolean
    config: ExplorerConfig
    pendingOpenPath?: string | null
  } {
    const base = {
      open: this.ownerCtx.hostDeps.isExplorerDeckOpen?.() ?? false,
      config: { ...this.state.config },
    }
    if (opts?.consumePending) {
      return {
        ...base,
        pendingOpenPath: this.ownerCtx.hostDeps.consumeExplorerPendingPath?.() ?? null,
      }
    }
    return base
  }

  async rememberDir(dirPath: string): Promise<void> {
    if (!dirPath) return
    let resolved = normalizeFsPath(dirPath)
    try {
      const st = await fsp.stat(resolved)
      if (!st.isDirectory()) {
        resolved = getParentDirPath(resolved) ?? resolved
      }
    } catch {
      return
    }
    if (!resolved || resolved === this.state.config.lastDirPath) return
    this.state.config = { ...this.state.config, lastDirPath: resolved }
    await this.ownerCtx.configPatch
      .storageSet(PLUGIN_ID, 'lastDirPath', resolved)
      .catch(() => undefined)
  }

  async updateConfig(partial: Partial<ExplorerConfig>): Promise<ExplorerConfig> {
    const next = normalizeExplorerConfig({ ...this.state.config, ...partial })
    this.state.config = next
    await this.ownerCtx.configPatch
      .applyPatch((p) => {
        const plugins = p.plugins ?? {}
        const prev = plugins[PLUGIN_ID] ?? { enabled: true }
        plugins[PLUGIN_ID] = {
          ...prev,
          enabled: prev.enabled ?? true,
          config: { ...(prev.config ?? {}), ...next },
        }
        p.plugins = plugins
        return p
      })
      .catch(() => undefined)
    return { ...next }
  }

  async listDrives(): Promise<ExplorerDrivesResponse> {
    const home = os.homedir()
    const candidatePlaces: ExplorerQuickPlace[] = [
      { id: 'desktop', label: '桌面', path: path.join(home, 'Desktop'), iconKind: 'desktop' },
      { id: 'downloads', label: '下载', path: path.join(home, 'Downloads'), iconKind: 'downloads' },
      { id: 'documents', label: '文档', path: path.join(home, 'Documents'), iconKind: 'documents' },
      { id: 'pictures', label: '图片', path: path.join(home, 'Pictures'), iconKind: 'pictures' },
      { id: 'home', label: '主目录', path: home, iconKind: 'home' },
    ]
    const [accessResults, drives] = await Promise.all([
      Promise.all(
        candidatePlaces.map((qp) =>
          fsp
            .access(qp.path)
            .then(() => true)
            .catch(() => false)
        )
      ),
      this.ownerCtx.osBridge.listLogicalDrives(),
    ])
    const quickPlaces = candidatePlaces.filter((_, idx) => accessResults[idx])
    return {
      quickPlaces: quickPlaces.map((qp) => ({ ...qp, path: normalizeFsPath(qp.path) })),
      drives,
    }
  }

  invalidateCache(dirPath?: string): void {
    if (!dirPath) {
      this.dirCache.clear()
      return
    }
    const keyPrefix = toFsPathKey(dirPath)
    if (!keyPrefix) return
    const isRoot = keyPrefix.endsWith('\\') || keyPrefix.endsWith('/')
    for (const key of [...this.dirCache.keys()]) {
      if (isRoot) {
        if (key.startsWith(keyPrefix)) this.dirCache.delete(key)
      } else if (
        key.startsWith(`${keyPrefix}|`) ||
        key.startsWith(`${keyPrefix}\\`) ||
        key.startsWith(`${keyPrefix}/`)
      ) {
        this.dirCache.delete(key)
      }
    }
  }

  private putDirCache(key: string, listing: ExplorerDirListing): void {
    if (this.dirCache.has(key)) {
      this.dirCache.delete(key)
    } else if (this.dirCache.size >= DIR_CACHE_MAX) {
      const oldest = this.dirCache.keys().next().value
      if (oldest !== undefined) this.dirCache.delete(oldest)
    }
    this.dirCache.set(key, { ts: Date.now(), listing })
  }

  async listDir(
    dirPath: string,
    opts?: { bypassCache?: boolean; showHidden?: boolean; maxEntries?: number }
  ): Promise<ExplorerDirListing> {
    const normPath = normalizeFsPath(dirPath)
    const showHidden = opts?.showHidden ?? this.state.config.showHidden
    const limit =
      typeof opts?.maxEntries === 'number' && Number.isFinite(opts.maxEntries)
        ? Math.max(1, Math.min(MAX_DIR_ENTRIES, Math.floor(opts.maxEntries)))
        : MAX_DIR_ENTRIES
    if (!normPath) {
      return {
        path: '',
        parentPath: null,
        entries: [],
        totalCount: 0,
        truncated: false,
        error: '路径不能为空',
      }
    }

    const cacheKey = `${toFsPathKey(normPath)}|${showHidden ? 1 : 0}|${limit}`
    if (!opts?.bypassCache) {
      const cached = this.dirCache.get(cacheKey)
      if (cached && Date.now() - cached.ts < DIR_CACHE_TTL_MS) {
        // 刷新 LRU 顺序
        this.dirCache.delete(cacheKey)
        this.dirCache.set(cacheKey, cached)
        return cached.listing
      }
    }

    const parentPath = getParentDirPath(normPath)
    let dirents: fs.Dirent[]
    try {
      dirents = await fsp.readdir(normPath, { withFileTypes: true })
    } catch (err) {
      return {
        path: normPath,
        parentPath,
        entries: [],
        totalCount: 0,
        truncated: false,
        error: friendlyFsError(err),
      }
    }

    const filtered = dirents.filter((d) => showHidden || !isHiddenName(d.name))
    filtered.sort((a, b) => {
      const aDir = a.isDirectory()
      const bDir = b.isDirectory()
      if (aDir !== bDir) return aDir ? -1 : 1
      return collator.compare(a.name, b.name)
    })
    const totalCount = filtered.length
    const truncated = filtered.length > limit
    const slice = filtered.slice(0, limit)

    const entries: ExplorerEntry[] = new Array(slice.length)
    let cursor = 0
    let sawSymlink = false
    const workerCount = Math.min(STAT_CONCURRENCY, slice.length)
    const workers: Promise<void>[] = []
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (true) {
            const idx = cursor++
            if (idx >= slice.length) break
            const d = slice[idx]
            const fullPath = normalizeFsPath(path.join(normPath, d.name))
            const isSymlink = d.isSymbolicLink()
            if (isSymlink) sawSymlink = true
            let isDir = d.isDirectory()
            let size = 0
            let mtimeMs = 0
            try {
              const st = isSymlink ? await fsp.stat(fullPath) : await fsp.lstat(fullPath)
              isDir = st.isDirectory()
              size = isDir ? 0 : st.size
              mtimeMs = st.mtimeMs
            } catch {
              // 断链或无权限条目保留基础信息，不中断整个目录列表
            }
            entries[idx] = {
              name: d.name,
              path: fullPath,
              isDir,
              isHidden: isHiddenName(d.name),
              isSymlink: isSymlink || undefined,
              size,
              mtimeMs,
              ext: isDir ? '' : path.extname(d.name).toLowerCase(),
            }
          }
        })()
      )
    }
    await Promise.all(workers)

    // 仅当存在符号链接（目标可能是目录导致 isDir 改变）时才需二次排序
    if (sawSymlink) {
      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        return collator.compare(a.name, b.name)
      })
    }

    const listing: ExplorerDirListing = {
      path: normPath,
      parentPath,
      entries,
      totalCount,
      truncated,
    }
    this.putDirCache(cacheKey, listing)
    return listing
  }

  async previewFile(filePath: string): Promise<ExplorerPreviewResult> {
    const normPath = normalizeFsPath(filePath)
    const name = path.basename(normPath)
    const ext = path.extname(name).toLowerCase()
    const lowerName = name.toLowerCase()
    if (!normPath) {
      return {
        path: '',
        name: '',
        kind: 'error',
        size: 0,
        mtimeMs: 0,
        ext: '',
        error: '无效的文件路径',
      }
    }

    let st: fs.Stats
    try {
      st = await fsp.stat(normPath)
    } catch (err) {
      return {
        path: normPath,
        name,
        kind: 'error',
        size: 0,
        mtimeMs: 0,
        ext,
        error: friendlyFsError(err),
      }
    }

    if (st.isDirectory()) {
      return {
        path: normPath,
        name,
        kind: 'error',
        size: 0,
        mtimeMs: st.mtimeMs,
        birthtimeMs: st.birthtimeMs,
        ext: '',
        error: '目标是文件夹而非文件',
      }
    }

    const baseMeta = {
      path: normPath,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      birthtimeMs: st.birthtimeMs,
      ext,
    }

    // 1. 图片（含 .svg：前端必须通过 <img src> 隔离渲染，绝不内联 DOM）
    const imageMime = IMAGE_MIME[ext]
    if (imageMime) {
      if (st.size > MAX_IMAGE_BYTES) {
        const iconDataUrl = await this.ownerCtx.osBridge.getFileIconDataUrl(normPath)
        return {
          ...baseMeta,
          kind: 'binary',
          mimeType: imageMime,
          iconDataUrl,
          note: `图片体积超过 8 MB 预览上限，请使用系统默认程序打开`,
        }
      }
      const registerPreview = this.ownerCtx.hostDeps.registerExplorerPreviewFile
      if (registerPreview) {
        try {
          await fsp.access(normPath, fs.constants.R_OK)
          const rawUrl = registerPreview(normPath, imageMime)
          const previewUrl = `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}v=${Math.trunc(st.mtimeMs)}-${st.size}`
          return {
            ...baseMeta,
            kind: 'image',
            mimeType: imageMime,
            previewUrl,
            dataUrl: previewUrl,
          }
        } catch (err) {
          return { ...baseMeta, kind: 'error', error: friendlyFsError(err) }
        }
      }
      try {
        const buf = await fsp.readFile(normPath)
        return {
          ...baseMeta,
          kind: 'image',
          mimeType: imageMime,
          dataUrl: `data:${imageMime};base64,${buf.toString('base64')}`,
        }
      } catch (err) {
        return { ...baseMeta, kind: 'error', error: friendlyFsError(err) }
      }
    }

    // 2. 音视频（优先走 sa-preview:// 原生流式协议避免 Base64 膨胀；单测环境回退 dataUrl）
    const audioMime = AUDIO_MIME[ext]
    if (audioMime) {
      if (st.size > MAX_MEDIA_BYTES) {
        const iconDataUrl = await this.ownerCtx.osBridge.getFileIconDataUrl(normPath)
        return {
          ...baseMeta,
          kind: 'binary',
          mimeType: audioMime,
          iconDataUrl,
          note: '音频体积超过 12 MB 预览上限，请使用系统播放器打开',
        }
      }
      const registerPreview = this.ownerCtx.hostDeps.registerExplorerPreviewFile
      if (registerPreview) {
        try {
          await fsp.access(normPath, fs.constants.R_OK)
          const rawUrl = registerPreview(normPath, audioMime)
          const previewUrl = `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}v=${Math.trunc(st.mtimeMs)}-${st.size}`
          return {
            ...baseMeta,
            kind: 'audio',
            mimeType: audioMime,
            previewUrl,
            dataUrl: previewUrl,
          }
        } catch (err) {
          return { ...baseMeta, kind: 'error', error: friendlyFsError(err) }
        }
      }
      try {
        const buf = await fsp.readFile(normPath)
        return {
          ...baseMeta,
          kind: 'audio',
          mimeType: audioMime,
          dataUrl: `data:${audioMime};base64,${buf.toString('base64')}`,
        }
      } catch (err) {
        return { ...baseMeta, kind: 'error', error: friendlyFsError(err) }
      }
    }

    const videoMime = VIDEO_MIME[ext]
    if (videoMime) {
      if (st.size > MAX_MEDIA_BYTES) {
        const iconDataUrl = await this.ownerCtx.osBridge.getFileIconDataUrl(normPath)
        return {
          ...baseMeta,
          kind: 'binary',
          mimeType: videoMime,
          iconDataUrl,
          note: '视频体积超过 12 MB 预览上限，请使用系统播放器打开',
        }
      }
      const registerPreview = this.ownerCtx.hostDeps.registerExplorerPreviewFile
      if (registerPreview) {
        try {
          await fsp.access(normPath, fs.constants.R_OK)
          const rawUrl = registerPreview(normPath, videoMime)
          const previewUrl = `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}v=${Math.trunc(st.mtimeMs)}-${st.size}`
          return {
            ...baseMeta,
            kind: 'video',
            mimeType: videoMime,
            previewUrl,
            dataUrl: previewUrl,
          }
        } catch (err) {
          return { ...baseMeta, kind: 'error', error: friendlyFsError(err) }
        }
      }
      try {
        const buf = await fsp.readFile(normPath)
        return {
          ...baseMeta,
          kind: 'video',
          mimeType: videoMime,
          dataUrl: `data:${videoMime};base64,${buf.toString('base64')}`,
        }
      } catch (err) {
        return { ...baseMeta, kind: 'error', error: friendlyFsError(err) }
      }
    }

    // 3. 文本 / 代码 / Markdown（仅流式读取前 64 KB）
    const isMarkdown = MARKDOWN_EXTENSIONS.has(ext)
    const isKnownText =
      isMarkdown || TEXT_EXTENSIONS.has(ext) || SPECIAL_TEXT_FILENAMES.has(lowerName)
    const shouldSniffText = isKnownText || (ext === '' && st.size <= MAX_UNKNOWN_TEXT_SIZE)

    if (shouldSniffText) {
      let fh: fsp.FileHandle | null = null
      try {
        fh = await fsp.open(normPath, 'r')
        const readLen = Math.min(st.size, TEXT_PREVIEW_BYTES)
        const buf = Buffer.alloc(readLen)
        const { bytesRead } = readLen > 0 ? await fh.read(buf, 0, readLen, 0) : { bytesRead: 0 }
        const slice = buf.subarray(0, bytesRead)
        if (!hasNullByte(slice)) {
          return {
            ...baseMeta,
            kind: isMarkdown ? 'markdown' : 'text',
            language: LANGUAGE_BY_EXT[ext] ?? (SPECIAL_TEXT_FILENAMES.has(lowerName) ? 'text' : undefined),
            content: slice.toString('utf8'),
            truncated: st.size > TEXT_PREVIEW_BYTES,
          }
        }
      } catch (err) {
        return { ...baseMeta, kind: 'error', error: friendlyFsError(err) }
      } finally {
        await fh?.close().catch(() => undefined)
      }
    }

    // 4. 其他二进制 / 大文档档案卡
    const iconDataUrl = await this.ownerCtx.osBridge.getFileIconDataUrl(normPath)
    return {
      ...baseMeta,
      kind: 'binary',
      iconDataUrl,
    }
  }

  async openFile(targetPath: string): Promise<boolean> {
    const normPath = normalizeFsPath(targetPath)
    if (!normPath) return false
    return this.ownerCtx.osBridge.openPath(normPath)
  }

  revealInSystem(targetPath: string): boolean {
    const normPath = normalizeFsPath(targetPath)
    if (!normPath) return false
    return this.ownerCtx.osBridge.showItemInFolder(normPath)
  }

  async mkdir(
    parentDir: string,
    name: string
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    const normParent = normalizeFsPath(parentDir)
    if (!normParent) return { ok: false, error: '父目录无效' }
    if (!isValidEntryName(name)) {
      return { ok: false, error: '文件夹名称不合法（不能包含路径分隔符或保留名称）' }
    }
    const target = normalizeFsPath(path.join(normParent, name))
    try {
      await fsp.mkdir(target, { recursive: false })
      this.invalidateCache(normParent)
      return { ok: true, path: target }
    } catch (err) {
      return { ok: false, error: friendlyFsError(err) }
    }
  }

  async createFile(
    parentDir: string,
    name: string
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    const normParent = normalizeFsPath(parentDir)
    if (!normParent) return { ok: false, error: '父目录无效' }
    if (!isValidEntryName(name)) {
      return { ok: false, error: '文件名不合法（不能包含路径分隔符或保留名称）' }
    }
    const target = normalizeFsPath(path.join(normParent, name))
    try {
      await fsp.writeFile(target, '', { flag: 'wx' })
      this.invalidateCache(normParent)
      return { ok: true, path: target }
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === 'EEXIST') return { ok: false, error: '同目录下已存在同名文件' }
      return { ok: false, error: friendlyFsError(err) }
    }
  }

  async setFileClipboard(
    effect: 'copy' | 'cut',
    paths: string[]
  ): Promise<{ ok: boolean; effect: 'copy' | 'cut' | 'none'; paths: string[] }> {
    const normEffect: 'copy' | 'cut' = effect === 'cut' ? 'cut' : 'copy'
    const seen = new Set<string>()
    const cleanPaths: string[] = []
    for (const raw of Array.isArray(paths) ? paths : []) {
      if (typeof raw !== 'string') continue
      const norm = normalizeFsPath(raw)
      if (!norm) continue
      const key = toFsPathKey(norm)
      if (seen.has(key)) continue
      seen.add(key)
      cleanPaths.push(norm)
    }
    this.fileClipboard = cleanPaths.length > 0 ? { effect: normEffect, paths: cleanPaths } : null

    const shellCmd = this.getShellContextCommand()
    if (cleanPaths.length === 0) {
      this.nativeClipboardSynced = false
      if (shellCmd) {
        await execFileAsync(shellCmd.exe, [...shellCmd.prefixArgs, 'clip-clear'], {
          windowsHide: true,
          timeout: 3000,
        }).catch(() => undefined)
      }
    } else if (shellCmd) {
      try {
        const { stdout } = await execFileAsync(
          shellCmd.exe,
          [...shellCmd.prefixArgs, 'clip-set', normEffect, ...cleanPaths],
          {
            windowsHide: true,
            timeout: 4000,
            encoding: 'utf8',
          }
        )
        const parsed = JSON.parse(stdout || '{}') as { ok?: boolean }
        this.nativeClipboardSynced = Boolean(parsed?.ok)
      } catch {
        this.nativeClipboardSynced = false
      }
    } else {
      this.nativeClipboardSynced = false
    }

    return {
      ok: true,
      effect: cleanPaths.length > 0 ? normEffect : 'none',
      paths: cleanPaths,
    }
  }

  async getFileClipboard(): Promise<{ effect: 'copy' | 'cut' | 'none'; paths: string[] }> {
    const shellCmd = this.getShellContextCommand()
    if (shellCmd) {
      try {
        const { stdout } = await execFileAsync(shellCmd.exe, [...shellCmd.prefixArgs, 'clip-get'], {
          windowsHide: true,
          timeout: 3000,
          encoding: 'utf8',
        })
        const parsed = JSON.parse(stdout || '{}') as { effect?: string; paths?: unknown }
        if (parsed.effect === 'none') {
          if (this.nativeClipboardSynced || !this.fileClipboard) {
            this.fileClipboard = null
            return { effect: 'none', paths: [] }
          }
          return {
            effect: this.fileClipboard.effect,
            paths: [...this.fileClipboard.paths],
          }
        }
        if ((parsed.effect === 'copy' || parsed.effect === 'cut') && Array.isArray(parsed.paths)) {
          const normPaths = parsed.paths
            .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
            .map((p) => normalizeFsPath(p))
            .filter(Boolean)
          this.nativeClipboardSynced = true
          if (normPaths.length > 0) {
            this.fileClipboard = { effect: parsed.effect, paths: normPaths }
            return { effect: parsed.effect, paths: normPaths }
          }
          this.fileClipboard = null
          return { effect: 'none', paths: [] }
        }
      } catch {
        // 回退内存剪贴板状态
      }
    }
    if (!this.fileClipboard || this.fileClipboard.paths.length === 0) {
      return { effect: 'none', paths: [] }
    }
    return {
      effect: this.fileClipboard.effect,
      paths: [...this.fileClipboard.paths],
    }
  }

  private async compressWithPowerShell(normPaths: string[], zipPath: string): Promise<void> {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$srcs = @($env:SA_ZIP_SRCS -split "\\r?\\n" | Where-Object { $_ -ne "" }); Compress-Archive -LiteralPath $srcs -DestinationPath $env:SA_ZIP_DEST -Force',
      ],
      {
        windowsHide: true,
        timeout: 60_000,
        env: {
          ...process.env,
          SA_ZIP_SRCS: normPaths.join('\n'),
          SA_ZIP_DEST: zipPath,
        },
      }
    )
  }

  async pasteFiles(
    targetDir: string
  ): Promise<{ ok: boolean; paths: string[]; error?: string }> {
    const normTarget = normalizeFsPath(targetDir)
    if (!normTarget) return { ok: false, paths: [], error: '目标目录无效' }
    let targetStat: fs.Stats
    try {
      targetStat = await fsp.stat(normTarget)
    } catch (err) {
      return { ok: false, paths: [], error: friendlyFsError(err) }
    }
    if (!targetStat.isDirectory()) {
      return { ok: false, paths: [], error: '目标不是有效的文件夹' }
    }

    const clip = await this.getFileClipboard()
    if (clip.effect === 'none' || clip.paths.length === 0) {
      return { ok: false, paths: [], error: '剪贴板中没有可粘贴的文件' }
    }

    const isSameOrDescendant = (ancestor: string, candidate: string): boolean => {
      const ancKey = toFsPathKey(ancestor)
      const candKey = toFsPathKey(candidate)
      if (!ancKey || !candKey) return false
      const sep = ancKey.endsWith('\\') || ancKey.endsWith('/') ? '' : isWindowsStylePath(ancestor) ? '\\' : '/'
      return candKey === ancKey || candKey.startsWith(`${ancKey}${sep}`)
    }

    const targetKey = toFsPathKey(normTarget)
    const pastedPaths: string[] = []
    const failedCutSources: string[] = []
    const errors: string[] = []
    let hadCutMove = false

    for (const rawSrc of clip.paths) {
      const normSrc = normalizeFsPath(rawSrc)
      if (!normSrc) continue
      let lstat: fs.Stats
      try {
        lstat = await fsp.lstat(normSrc)
      } catch (err) {
        errors.push(friendlyFsError(err))
        if (clip.effect === 'cut') failedCutSources.push(normSrc)
        continue
      }

      let isDirLike = lstat.isDirectory()
      if (!isDirLike && lstat.isSymbolicLink()) {
        try {
          const targetSt = await fsp.stat(normSrc)
          isDirLike = targetSt.isDirectory()
        } catch {
          isDirLike = false
        }
      }

      if (isDirLike) {
        let blocked = isSameOrDescendant(normSrc, normTarget)
        if (!blocked) {
          try {
            const [realSrc, realTarget] = await Promise.all([
              fsp.realpath(normSrc),
              fsp.realpath(normTarget),
            ])
            blocked = isSameOrDescendant(realSrc, realTarget)
          } catch {
            // 忽略 realpath 解析失败，继续使用词法校验结果
          }
        }
        if (blocked) {
          errors.push('不能将文件夹粘贴到自身或子目录中')
          if (clip.effect === 'cut') failedCutSources.push(normSrc)
          continue
        }
      }

      const srcParent = getParentDirPath(normSrc)
      const sameDir = Boolean(srcParent && toFsPathKey(srcParent) === targetKey)
      if (clip.effect === 'cut' && sameDir) {
        pastedPaths.push(normSrc)
        continue
      }

      const dest = await this.resolveNonCollidingPath(
        normTarget,
        path.basename(normSrc),
        isDirLike,
        'copy'
      )

      try {
        if (clip.effect === 'copy') {
          await fsp.cp(normSrc, dest, { recursive: true, force: false, errorOnExist: true })
          pastedPaths.push(dest)
        } else {
          try {
            await fsp.rename(normSrc, dest)
          } catch (err) {
            if ((err as { code?: string })?.code === 'EXDEV') {
              await fsp.cp(normSrc, dest, { recursive: true, force: false, errorOnExist: true })
              await fsp.rm(normSrc, { recursive: true, force: true })
            } else {
              throw err
            }
          }
          pastedPaths.push(dest)
          hadCutMove = true
          if (srcParent) this.invalidateCache(srcParent)
          this.invalidateCache(normSrc)
        }
      } catch (err) {
        errors.push(friendlyFsError(err))
        if (clip.effect === 'cut') failedCutSources.push(normSrc)
      }
    }

    this.invalidateCache(normTarget)

    if (clip.effect === 'cut') {
      const shellCmd = this.getShellContextCommand()
      if (errors.length === 0 && (hadCutMove || pastedPaths.length > 0)) {
        this.fileClipboard = null
        this.nativeClipboardSynced = false
        if (shellCmd) {
          await execFileAsync(shellCmd.exe, [...shellCmd.prefixArgs, 'clip-clear'], {
            windowsHide: true,
            timeout: 3000,
          }).catch(() => undefined)
        }
      } else if (errors.length > 0 && hadCutMove) {
        this.fileClipboard =
          failedCutSources.length > 0 ? { effect: 'cut', paths: failedCutSources } : null
        if (shellCmd) {
          if (failedCutSources.length > 0) {
            try {
              const { stdout } = await execFileAsync(
                shellCmd.exe,
                [...shellCmd.prefixArgs, 'clip-set', 'cut', ...failedCutSources],
                { windowsHide: true, timeout: 4000, encoding: 'utf8' }
              )
              const parsed = JSON.parse(stdout || '{}') as { ok?: boolean }
              this.nativeClipboardSynced = Boolean(parsed?.ok)
            } catch {
              this.nativeClipboardSynced = false
            }
          } else {
            this.nativeClipboardSynced = false
            await execFileAsync(shellCmd.exe, [...shellCmd.prefixArgs, 'clip-clear'], {
              windowsHide: true,
              timeout: 3000,
            }).catch(() => undefined)
          }
        } else {
          this.nativeClipboardSynced = false
        }
      }
    }

    return {
      ok: errors.length === 0 && pastedPaths.length > 0,
      paths: pastedPaths,
      ...(errors.length > 0 ? { error: errors[0] } : {}),
    }
  }

  openWith(targetPath: string): { ok: boolean; error?: string } {
    const normPath = normalizeFsPath(targetPath)
    if (!normPath) return { ok: false, error: '无效的文件路径' }
    if (this.isNativeShellBlocked()) {
      return { ok: false, error: '当前环境不支持打开方式对话框' }
    }
    try {
      const child = spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', normPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.unref()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: friendlyFsError(err) }
    }
  }

  async openInTerminal(dirPath: string): Promise<{ ok: boolean; error?: string }> {
    const normPath = normalizeFsPath(dirPath)
    if (!normPath) return { ok: false, error: '无效的目录路径' }
    if (this.isNativeShellBlocked()) {
      return { ok: false, error: '当前环境不支持打开终端' }
    }
    let resolvedDir = normPath
    try {
      const st = await fsp.stat(normPath)
      if (!st.isDirectory()) {
        resolvedDir = getParentDirPath(normPath) ?? normPath
      }
    } catch {
      return { ok: false, error: '路径不存在或已被移除' }
    }

    const launchPowershell = (): { ok: boolean; error?: string } => {
      try {
        const child = spawn(
          'powershell.exe',
          ['-NoExit', '-Command', 'Set-Location -LiteralPath $env:SA_EXPLORER_DIR'],
          {
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
            env: { ...process.env, SA_EXPLORER_DIR: resolvedDir },
          }
        )
        child.unref()
        return { ok: true }
      } catch (err) {
        return { ok: false, error: friendlyFsError(err) }
      }
    }

    return await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false
      try {
        const child = spawn('wt.exe', ['-d', resolvedDir], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        child.once('error', () => {
          if (settled) return
          settled = true
          resolve(launchPowershell())
        })
        child.once('spawn', () => {
          if (settled) return
          settled = true
          child.unref()
          resolve({ ok: true })
        })
      } catch {
        resolve(launchPowershell())
      }
    })
  }

  async compressToZip(
    targetPaths: string[]
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    const normPaths = (Array.isArray(targetPaths) ? targetPaths : [])
      .map((p) => (typeof p === 'string' ? normalizeFsPath(p) : ''))
      .filter(Boolean)
    if (normPaths.length === 0) return { ok: false, error: '未选择要压缩的项目' }

    const first = normPaths[0]
    const parentDir = getParentDirPath(first)
    if (!parentDir) return { ok: false, error: '无法压缩磁盘根目录' }

    let firstStat: fs.Stats
    try {
      firstStat = await fsp.stat(first)
    } catch (err) {
      return { ok: false, error: friendlyFsError(err) }
    }

    const parentKey = toFsPathKey(parentDir)
    const allSameParent = normPaths.every((p) => toFsPathKey(getParentDirPath(p) ?? '') === parentKey)
    const stem =
      normPaths.length === 1
        ? firstStat.isDirectory()
          ? path.basename(first)
          : path.basename(first, path.extname(first)) || path.basename(first)
        : path.basename(parentDir) || 'archive'

    const zipPath = await this.resolveNonCollidingPath(parentDir, stem, false, 'zip')

    try {
      if (allSameParent) {
        const names = normPaths.map((p) => path.basename(p))
        await execFileAsync('tar.exe', ['-a', '-c', '-f', zipPath, '-C', parentDir, '--', ...names], {
          windowsHide: true,
          timeout: 60_000,
        })
      } else if (process.platform === 'win32') {
        await this.compressWithPowerShell(normPaths, zipPath)
      } else {
        return { ok: false, error: '当前环境不支持跨目录压缩' }
      }
      this.invalidateCache(parentDir)
      return { ok: true, path: zipPath }
    } catch (err) {
      if (process.platform === 'win32' && allSameParent) {
        try {
          await this.compressWithPowerShell(normPaths, zipPath)
          this.invalidateCache(parentDir)
          return { ok: true, path: zipPath }
        } catch (psErr) {
          return { ok: false, error: friendlyFsError(psErr) }
        }
      }
      return { ok: false, error: friendlyFsError(err) }
    }
  }

  async extractZip(zipPath: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    const normZip = normalizeFsPath(zipPath)
    const parentDir = getParentDirPath(normZip)
    if (!normZip || !parentDir) return { ok: false, error: '无效的压缩包路径' }
    try {
      const st = await fsp.stat(normZip)
      if (!st.isFile()) return { ok: false, error: '目标不是有效的压缩文件' }
    } catch (err) {
      return { ok: false, error: friendlyFsError(err) }
    }

    const stem = path.basename(normZip, path.extname(normZip)) || 'extracted'
    const outDir = await this.resolveNonCollidingPath(parentDir, stem, true, 'extract')
    await fsp.mkdir(outDir, { recursive: true })

    try {
      await execFileAsync('tar.exe', ['-x', '-f', normZip, '-C', outDir], {
        windowsHide: true,
        timeout: 60_000,
      })
      this.invalidateCache(parentDir)
      return { ok: true, path: outDir }
    } catch (err) {
      if (process.platform === 'win32') {
        try {
          await execFileAsync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              'Expand-Archive -LiteralPath $env:SA_ZIP_SRC -DestinationPath $env:SA_ZIP_DEST -Force',
            ],
            {
              windowsHide: true,
              timeout: 60_000,
              env: {
                ...process.env,
                SA_ZIP_SRC: normZip,
                SA_ZIP_DEST: outDir,
              },
            }
          )
          this.invalidateCache(parentDir)
          return { ok: true, path: outDir }
        } catch (psErr) {
          await fsp.rm(outDir, { recursive: true, force: true }).catch(() => undefined)
          return { ok: false, error: friendlyFsError(psErr) }
        }
      }
      await fsp.rm(outDir, { recursive: true, force: true }).catch(() => undefined)
      return { ok: false, error: friendlyFsError(err) }
    }
  }

  showProperties(targetPath: string): { ok: boolean; error?: string } {
    const normPath = normalizeFsPath(targetPath)
    if (!normPath) return { ok: false, error: '无效的路径' }
    const shellCmd = this.getShellContextCommand()
    if (!shellCmd) return { ok: false, error: '当前环境不支持原生属性对话框' }
    try {
      const child = spawn(shellCmd.exe, [...shellCmd.prefixArgs, 'properties', normPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.unref()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: friendlyFsError(err) }
    }
  }

  async showNativeContextMenu(opts: {
    kind: 'entry' | 'background'
    path: string
    screenX: number
    screenY: number
  }): Promise<{ ok: boolean; invoked: boolean; error?: string }> {
    const normPath = normalizeFsPath(opts?.path ?? '')
    if (!normPath) return { ok: false, invoked: false, error: '无效的路径' }
    const shellCmd = this.getShellContextCommand()
    if (!shellCmd) return { ok: false, invoked: false, error: '当前环境不支持原生右键菜单' }
    const cmd = opts.kind === 'background' ? 'bgmenu' : 'menu'
    const rawDipX = Number.isFinite(opts.screenX) ? opts.screenX : 0
    const rawDipY = Number.isFinite(opts.screenY) ? opts.screenY : 0
    const displays = this.ownerCtx.hostDeps.listDisplays?.() ?? []
    let px: { x: number; y: number }
    if (displays.length > 0) {
      px = dipToPhysicalPoint(displays, rawDipX, rawDipY)
    } else {
      const primary = this.ownerCtx.hostDeps.getPrimaryDisplayMetrics?.()
      if (primary && primary.bounds.x === 0 && primary.bounds.y === 0 && primary.scaleFactor > 0) {
        px = {
          x: Math.round(rawDipX * primary.scaleFactor),
          y: Math.round(rawDipY * primary.scaleFactor),
        }
      } else {
        px = { x: Math.round(rawDipX), y: Math.round(rawDipY) }
      }
    }

    return await new Promise<{ ok: boolean; invoked: boolean; error?: string }>((resolve) => {
      let settled = false
      let buf = ''
      let child: ReturnType<typeof spawn> | null = null

      const finish = (res: { ok: boolean; invoked: boolean; error?: string }) => {
        if (settled) return
        settled = true
        if (child?.stdout) {
          child.stdout.removeAllListeners('data')
          child.stdout.removeAllListeners('end')
          child.stdout.destroy()
        }
        child?.unref()
        if (res.ok && res.invoked) {
          const dirToClear =
            opts.kind === 'background' ? normPath : (getParentDirPath(normPath) ?? normPath)
          this.invalidateCache(dirToClear)
        }
        resolve(res)
      }

      const parseAndFinish = (line: string) => {
        let invoked = false
        try {
          const parsed = JSON.parse(line.trim() || '{}') as { ok?: boolean; invoked?: boolean; error?: string }
          if (parsed.ok === false) {
            finish({ ok: false, invoked: false, error: parsed.error || '原生菜单不可用' })
            return
          }
          invoked = Boolean(parsed.invoked)
        } catch {
          invoked = false
        }
        finish({ ok: true, invoked })
      }

      try {
        child = spawn(
          shellCmd.exe,
          [...shellCmd.prefixArgs, cmd, String(px.x), String(px.y), normPath],
          {
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
          }
        )
      } catch (err) {
        finish({ ok: false, invoked: false, error: friendlyFsError(err) })
        return
      }

      child.once('error', (err) => {
        finish({ ok: false, invoked: false, error: friendlyFsError(err) })
      })

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        buf += chunk
        const nl = buf.indexOf('\n')
        if (nl >= 0) {
          parseAndFinish(buf.slice(0, nl))
        }
      })
      child.stdout?.once('end', () => {
        parseAndFinish(buf)
      })
      child.once('close', () => {
        parseAndFinish(buf)
      })
    })
  }

  async rename(
    oldPath: string,
    newName: string
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    const normOld = normalizeFsPath(oldPath)
    const parent = getParentDirPath(normOld)
    if (!normOld || !parent) return { ok: false, error: '无法重命名根目录或无效路径' }
    if (!isValidEntryName(newName)) {
      return { ok: false, error: '新名称不合法（不能包含路径分隔符或保留名称）' }
    }
    const target = normalizeFsPath(path.join(parent, newName))
    if (target === normOld) return { ok: true, path: target }
    try {
      const targetExists = await fsp
        .access(target)
        .then(() => true)
        .catch(() => false)
      if (targetExists && target.toLowerCase() !== normOld.toLowerCase()) {
        return { ok: false, error: '同目录下已存在同名项' }
      }
      await fsp.rename(normOld, target)
      this.invalidateCache(parent)
      this.invalidateCache(normOld)
      return { ok: true, path: target }
    } catch (err) {
      return { ok: false, error: friendlyFsError(err) }
    }
  }

  async trash(targetPath: string): Promise<{ ok: boolean; error?: string }> {
    const normTarget = normalizeFsPath(targetPath)
    const parent = getParentDirPath(normTarget)
    if (!normTarget || !parent) return { ok: false, error: '无法移除磁盘根目录或无效路径' }
    const ok = await this.ownerCtx.osBridge.trashItem(normTarget)
    if (!ok) {
      return { ok: false, error: '未能移至回收站（文件可能被占用或当前环境不支持）' }
    }
    this.invalidateCache(parent)
    this.invalidateCache(normTarget)
    return { ok: true }
  }
}
