import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_EXPLORER_CONFIG,
  getParentDirPath,
  isValidEntryName,
  normalizeExplorerConfig,
  normalizeFsPath,
  toFsPathKey,
  type ExplorerConfig,
  type ExplorerDirListing,
  type ExplorerDrivesResponse,
  type ExplorerEntry,
  type ExplorerPreviewResult,
  type ExplorerQuickPlace,
} from '@superagent/shared'
import '@superagent/host-kernel'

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
    gw.expose('explorer.rename', (oldPath: string, newName: string) => this.rename(oldPath, newName))
    gw.expose('explorer.trash', (targetPath: string) => this.trash(targetPath))
  }

  toggle(displayId?: string): boolean {
    return this.ownerCtx.hostDeps.toggleExplorerDeck?.(displayId) ?? false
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
