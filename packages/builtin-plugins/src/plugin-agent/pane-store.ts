import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { writeAtomic } from '@superagent/host-kernel'
import {
  MAX_OPEN_PANES_PER_SESSION,
  MAX_OPEN_PANES_UNTRUSTED,
  MAX_PANE_DIFF_FILES,
  MAX_PANE_DIFF_FILES_UNTRUSTED,
  MAX_PANE_IMAGES,
  MAX_PANE_IMAGES_TOTAL_BYTES,
  MAX_PANE_IMAGES_TOTAL_BYTES_UNTRUSTED,
  MAX_PANE_IMAGES_UNTRUSTED,
  MAX_PANE_IMAGE_BYTES,
  MAX_PANE_IMAGE_BYTES_UNTRUSTED,
  MAX_PANE_IMAGE_SNAPSHOT_THRESHOLD_BYTES,
  MAX_PANE_TEXT_BYTES,
  MAX_PANE_TEXT_BYTES_UNTRUSTED,
  MAX_RECENTLY_CLOSED_PANES,
  MAX_SESSION_PANES_TOTAL_BYTES,
  MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED,
  PANE_APPEND_INLINE_MAX_BYTES,
  PANE_EVENT_COALESCE_MS,
  PANE_RATE_LIMIT_MAX_OPS,
  PANE_RATE_LIMIT_MAX_OPS_UNTRUSTED,
  PANE_RATE_LIMIT_WINDOW_MS,
  PANE_RATE_LIMIT_WINDOW_MS_UNTRUSTED,
  PANE_REMOTE_ASSET_MAX_DATA_URL_BYTES,
  PANE_REMOTE_ASSET_RAW_BYPASS_BYTES,
  SessionPaneCloseInputSchema,
  SessionPaneOpenFileInputSchema,
  SessionPaneOpenInputSchema,
  SessionPaneUpdateInputSchema,
  buildDeterministicFilePaneId,
  buildUnifiedDiffFromBeforeAfter,
  inferCodeLanguageFromPath,
  isSafeGitRef,
  isSessionUntrustedTainted,
  isValidPaneAssetId,
  isValidPaneId,
  parseMultiFileUnifiedDiff,
  stripExternalHttpImagesFromMarkdown,
  utf8ByteLength,
  validateStructuredPaneData,
  validateWithSchema,
  type AgentPaneEvent,
  type RouterTrustLevel,
  type SessionPaneAssetResult,
  type SessionPaneClosedSummary,
  type SessionPaneCloseInput,
  type SessionPaneCloseResult,
  type SessionPaneDetail,
  type SessionPaneDiffFile,
  type SessionPaneErrorCode,
  type SessionPaneGetOptions,
  type SessionPaneGitMeta,
  type SessionPaneImageInput,
  type SessionPaneImageItem,
  type SessionPaneImageMimeType,
  type SessionPaneKind,
  type SessionPaneListResult,
  type SessionPaneOpenFileInput,
  type SessionPaneOpenInput,
  type SessionPaneOpenResult,
  type SessionPanePayload,
  type SessionPaneReadAssetOptions,
  type SessionPaneReorderResult,
  type SessionPaneRestoreResult,
  type SessionPaneSummary,
  type SessionPaneUpdateInput,
} from '@superagent/shared'
import { isPathWithinBase, resolveRealNormalizedPath } from './router/scope-guard'
import {
  detectImageFormatFromBuffer,
  sanitizeAttachmentName,
  stripDataUrlPrefix,
  writeAtomicBinary,
  type AgentSessionStore,
} from './session-store'

const execFileAsync = promisify(execFile)

const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/
const MANIFEST_CACHE_LRU_MAX = 48
const GIT_DIFF_TIMEOUT_MS = 5_000
const GIT_DIFF_MAX_BUFFER_BYTES = 2 * 1024 * 1024
const ASSET_EXT_BY_MIME: Record<SessionPaneImageMimeType, 'png' | 'jpg' | 'webp' | 'gif'> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

function isValidSessionId(id: string): boolean {
  return (
    typeof id === 'string' &&
    SESSION_ID_RE.test(id) &&
    !id.includes('..') &&
    !id.includes('/') &&
    !id.includes('\\')
  )
}

function makePaneId(): string {
  return `pane-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
}

function makeAssetId(idx: number): string {
  return `ast-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}-${idx}`
}

function formatCompactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function deriveSourceHint(payload: SessionPanePayload): string {
  switch (payload.kind) {
    case 'markdown':
      return payload.filePath || formatCompactBytes(utf8ByteLength(payload.content))
    case 'code':
      return payload.filePath
        ? payload.filePath
        : payload.language
          ? `${payload.language} · ${formatCompactBytes(utf8ByteLength(payload.code))}`
          : formatCompactBytes(utf8ByteLength(payload.code))
    case 'image':
      return payload.items.length === 1 ? '1 image' : `${payload.items.length} images`
    case 'diff': {
      const count = payload.files.length
      if (payload.source === 'git' && payload.gitMeta) {
        return `git: ${payload.gitMeta.scope} (${count} ${count === 1 ? 'file' : 'files'})`
      }
      return `${count} ${count === 1 ? 'file' : 'files'}`
    }
    case 'structured':
      return payload.format
  }
}

function computePayloadApproxBytes(payload: SessionPanePayload): number {
  if (payload.kind === 'markdown') return utf8ByteLength(payload.content)
  if (payload.kind === 'code') return utf8ByteLength(payload.code)
  if (payload.kind === 'image') {
    return payload.items.reduce((sum, item) => sum + (item.sizeBytes || 0), 0)
  }
  if (payload.kind === 'diff') {
    return payload.files.reduce((sum, f) => sum + utf8ByteLength(f.unifiedDiff), 0)
  }
  try {
    return utf8ByteLength(JSON.stringify(payload.data) ?? '')
  } catch {
    return 0
  }
}

function buildSummaryFromDetail(detail: SessionPaneDetail): SessionPaneSummary {
  const { payload: _drop, ...summary } = detail
  return { ...summary }
}

interface StoredClosedPaneRecord {
  paneId: string
  closedAt: number
  assetIds: string[]
  assetFileNames?: string[]
  title?: string
  kind?: SessionPaneKind
}

interface StoredManifest {
  version: 1
  sessionId: string
  paneRevision: number
  panes: SessionPaneSummary[]
  recentlyClosed?: StoredClosedPaneRecord[]
}

export type PaneGitCommandRunner = (
  args: string[],
  cwd: string
) => Promise<{ stdout: string; stderr: string }>

export type PaneRemoteImageResizer = (input: {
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

export interface SessionPaneStoreOptions {
  sessionStore: AgentSessionStore
  onPaneEvent?: (event: AgentPaneEvent) => void
  onOpenPaneCountChanged?: (sessionId: string, openPaneCount: number) => Promise<void> | void
  gitRunner?: PaneGitCommandRunner
  resizeImageForRemote?: () => PaneRemoteImageResizer | undefined
}

export type PaneOpResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: SessionPaneErrorCode; error: string; currentRevision?: number }

interface PendingAppendEvent {
  timer: ReturnType<typeof setTimeout>
  sessionId: string
  paneId: string
  baseRevision: number
  paneRevision: number
  pane: SessionPaneSummary
  focus?: boolean
  chunks: Array<{ text: string; separator?: string }>
  totalBytes: number
  deferred: boolean
}

const defaultGitRunner: PaneGitCommandRunner = async (args, cwd) => {
  const res = await execFileAsync('git', ['--no-optional-locks', ...args], {
    cwd,
    windowsHide: true,
    timeout: GIT_DIFF_TIMEOUT_MS,
    maxBuffer: GIT_DIFF_MAX_BUFFER_BYTES,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
    },
  })
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
}

/**
 * 面向会话动态分栏的瘦身原子持久化存储（`userdata/agent/panes/<sessionId>/`）。
 * 与 `sessions/index.json` 及 `<sessionId>.json` 完全解耦：
 * - `manifest.json` 仅存轻量摘要与 `paneRevision`
 * - `items/<paneId>.json` 单栏独立载荷按需读取
 * - `assets/<assetId>.<ext>` 独立二进制位图资产 + 串行队列内引用集合 GC
 */
function isDirectWorkspaceFileOpenInput(input: SessionPaneOpenInput): boolean {
  if (input.kind === 'image') {
    return (
      Array.isArray(input.images) &&
      input.images.length > 0 &&
      input.images.every((img) => img.source === 'workspace-file')
    )
  }
  if (input.kind === 'markdown') {
    return Boolean(input.filePath) && input.content === undefined
  }
  if (input.kind === 'code') {
    return Boolean(input.filePath) && input.code === undefined
  }
  if (input.kind === 'diff') {
    return input.diffSource === 'git'
  }
  return false
}

function mapLocalFsError(err: unknown): { code: SessionPaneErrorCode; error: string } {
  const errCode = (err as NodeJS.ErrnoException)?.code
  const msg = err instanceof Error ? err.message : String(err)
  if (errCode === 'ENOENT') {
    return { code: 'FILE_NOT_FOUND', error: msg }
  }
  if (errCode === 'EISDIR') {
    return { code: 'INVALID_PARAMS', error: msg }
  }
  if (errCode === 'ERR_FS_FILE_TOO_LARGE') {
    return { code: 'PAYLOAD_TOO_LARGE', error: msg }
  }
  return { code: 'PATH_OUT_OF_WORKSPACE', error: msg }
}

export class SessionPaneStore {
  readonly panesDir: string
  private readonly sessionStore: AgentSessionStore
  private readonly onPaneEvent: ((event: AgentPaneEvent) => void) | null
  private readonly onOpenPaneCountChanged:
    | ((sessionId: string, openPaneCount: number) => Promise<void> | void)
    | null
  private readonly gitRunner: PaneGitCommandRunner
  private readonly getResizer: () => PaneRemoteImageResizer | undefined

  private readonly sessionQueues = new Map<string, Promise<unknown>>()
  private readonly manifestCache = new Map<string, StoredManifest>()
  private readonly rateBuckets = new Map<string, number[]>()
  private readonly pendingAppendEvents = new Map<string, PendingAppendEvent>()
  private readonly deletingSessions = new Set<string>()
  private disposed = false

  constructor(opts: SessionPaneStoreOptions) {
    this.sessionStore = opts.sessionStore
    this.panesDir = path.join(opts.sessionStore.agentDir, 'panes')
    this.onPaneEvent = opts.onPaneEvent ?? null
    this.onOpenPaneCountChanged = opts.onOpenPaneCountChanged ?? null
    this.gitRunner = opts.gitRunner ?? defaultGitRunner
    this.getResizer = opts.resizeImageForRemote ?? (() => undefined)
  }

  private sessionPaneDir(sessionId: string): string {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid sessionId: ${sessionId}`)
    }
    return path.join(this.panesDir, sessionId)
  }

  private manifestPath(sessionId: string): string {
    return path.join(this.sessionPaneDir(sessionId), 'manifest.json')
  }

  private itemsDir(sessionId: string): string {
    return path.join(this.sessionPaneDir(sessionId), 'items')
  }

  private itemPath(sessionId: string, paneId: string): string {
    if (!isValidPaneId(paneId)) {
      throw new Error(`Invalid paneId: ${paneId}`)
    }
    return path.join(this.itemsDir(sessionId), `${paneId}.json`)
  }

  private assetsDir(sessionId: string): string {
    return path.join(this.sessionPaneDir(sessionId), 'assets')
  }

  private rememberManifest(manifest: StoredManifest): void {
    if (this.manifestCache.has(manifest.sessionId)) {
      this.manifestCache.delete(manifest.sessionId)
    } else if (this.manifestCache.size >= MANIFEST_CACHE_LRU_MAX) {
      const oldest = this.manifestCache.keys().next().value
      if (oldest !== undefined) this.manifestCache.delete(oldest)
    }
    this.manifestCache.set(manifest.sessionId, structuredClone(manifest))
  }

  private enqueue<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.sessionQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (this.sessionQueues.get(sessionId) === tail) {
        this.sessionQueues.delete(sessionId)
      }
    })
    return run
  }

  private async readManifestUnlocked(sessionId: string): Promise<StoredManifest> {
    const cached = this.manifestCache.get(sessionId)
    if (cached) {
      this.rememberManifest(cached)
      return structuredClone(cached)
    }
    try {
      const raw = await fsp.readFile(this.manifestPath(sessionId), 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredManifest>
      if (!parsed || !Array.isArray(parsed.panes)) {
        return { version: 1, sessionId, paneRevision: 0, panes: [] }
      }
      const manifest: StoredManifest = {
        version: 1,
        sessionId,
        paneRevision:
          typeof parsed.paneRevision === 'number' && Number.isFinite(parsed.paneRevision)
            ? Math.max(0, Math.floor(parsed.paneRevision))
            : 0,
        panes: parsed.panes,
        ...(Array.isArray(parsed.recentlyClosed)
          ? { recentlyClosed: parsed.recentlyClosed.slice(0, MAX_RECENTLY_CLOSED_PANES) }
          : {}),
      }
      this.rememberManifest(manifest)
      return structuredClone(manifest)
    } catch {
      return { version: 1, sessionId, paneRevision: 0, panes: [] }
    }
  }

  private async writeManifestUnlocked(manifest: StoredManifest): Promise<void> {
    manifest.panes.sort((a, b) => a.order - b.order)
    manifest.panes.forEach((p, idx) => {
      p.order = idx
    })
    this.rememberManifest(manifest)
    await writeAtomic(this.manifestPath(manifest.sessionId), JSON.stringify(manifest))
  }

  private async readItemUnlocked(
    sessionId: string,
    paneId: string
  ): Promise<SessionPaneDetail | null> {
    try {
      const raw = await fsp.readFile(this.itemPath(sessionId, paneId), 'utf8')
      const parsed = JSON.parse(raw) as SessionPaneDetail
      if (!parsed || typeof parsed.id !== 'string' || !parsed.payload) return null
      return parsed
    } catch {
      return null
    }
  }

  private async writeItemUnlocked(detail: SessionPaneDetail): Promise<void> {
    await writeAtomic(this.itemPath(detail.sessionId, detail.id), JSON.stringify(detail))
  }

  private async computeSessionDiskBytesUnlocked(sessionId: string): Promise<number> {
    let total = 0
    for (const sub of [this.itemsDir(sessionId), this.assetsDir(sessionId)]) {
      try {
        const entries = await fsp.readdir(sub, { withFileTypes: true })
        const sizes = await Promise.all(
          entries
            .filter((entry) => entry.isFile())
            .map(async (entry) => {
              const st = await fsp.stat(path.join(sub, entry.name)).catch(() => null)
              return st?.size ?? 0
            })
        )
        for (const s of sizes) total += s
      } catch {
        // 目录不存在忽略
      }
    }
    return total
  }

  /**
   * 串行写队列内基于引用集合的孤儿文件 GC：
   * 仅保留「活跃分栏 ∪ 最近关闭软保留栈」引用的 `items/*` 与 `assets/*`。
   * 仅对 `kind === 'image'` 分栏读取 item JSON，避免扫描无关文本/Diff 文件。
   */
  private async gcOrphanFilesUnlocked(
    sessionId: string,
    manifest: StoredManifest
  ): Promise<void> {
    const keepPaneIds = new Set<string>(manifest.panes.map((p) => p.id))
    const imagePaneIdsToRead = new Set<string>()
    const keepAssetFileNames = new Set<string>()
    const legacyFallbackIds = new Set<string>()
    const closedByPaneId = new Map<string, StoredClosedPaneRecord>()
    for (const p of manifest.panes) {
      if (p.kind === 'image') imagePaneIdsToRead.add(p.id)
    }
    for (const rec of manifest.recentlyClosed ?? []) {
      keepPaneIds.add(rec.paneId)
      closedByPaneId.set(rec.paneId, rec)
      for (const fname of rec.assetFileNames ?? []) {
        keepAssetFileNames.add(fname)
      }
      if (rec.kind === 'image' && (!rec.assetFileNames || rec.assetFileNames.length === 0)) {
        imagePaneIdsToRead.add(rec.paneId)
      }
    }

    for (const paneId of imagePaneIdsToRead) {
      const detail = await this.readItemUnlocked(sessionId, paneId)
      if (detail?.payload.kind === 'image') {
        for (const item of detail.payload.items) {
          if (item.snapshotted) {
            keepAssetFileNames.add(`${item.assetId}.${ASSET_EXT_BY_MIME[item.mimeType]}`)
          }
        }
      } else if (!detail) {
        const rec = closedByPaneId.get(paneId)
        if (rec && (!rec.assetFileNames || rec.assetFileNames.length === 0)) {
          for (const aid of rec.assetIds) legacyFallbackIds.add(aid)
        }
      }
    }

    try {
      const itemFiles = await fsp.readdir(this.itemsDir(sessionId), { withFileTypes: true })
      for (const entry of itemFiles) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        const pid = entry.name.slice(0, -'.json'.length)
        if (!keepPaneIds.has(pid)) {
          await fsp.unlink(path.join(this.itemsDir(sessionId), entry.name)).catch(() => undefined)
        }
      }
    } catch {
      // ignore
    }

    try {
      const assetFiles = await fsp.readdir(this.assetsDir(sessionId), { withFileTypes: true })
      for (const entry of assetFiles) {
        if (!entry.isFile()) continue
        const dotIdx = entry.name.lastIndexOf('.')
        const aid = dotIdx > 0 ? entry.name.slice(0, dotIdx) : entry.name
        if (!keepAssetFileNames.has(entry.name) && !legacyFallbackIds.has(aid)) {
          await fsp.unlink(path.join(this.assetsDir(sessionId), entry.name)).catch(() => undefined)
        }
      }
    } catch {
      // ignore
    }
  }

  private async collectOtherReservedAssetsUnlocked(
    sessionId: string,
    manifest: StoredManifest,
    targetPaneId: string
  ): Promise<{ otherAssetIds: Set<string>; otherAssetFileNames: Set<string> }> {
    const otherAssetIds = new Set<string>()
    const otherAssetFileNames = new Set<string>()
    const otherImagePaneIds = new Set<string>()
    for (const p of manifest.panes) {
      if (p.id !== targetPaneId && p.kind === 'image') otherImagePaneIds.add(p.id)
    }
    for (const rec of manifest.recentlyClosed ?? []) {
      if (rec.paneId === targetPaneId) continue
      for (const aid of rec.assetIds) otherAssetIds.add(aid)
      for (const fname of rec.assetFileNames ?? []) otherAssetFileNames.add(fname)
      if (rec.kind === 'image' && (!rec.assetFileNames || rec.assetFileNames.length === 0)) {
        otherImagePaneIds.add(rec.paneId)
      }
    }
    for (const paneId of otherImagePaneIds) {
      const detail = await this.readItemUnlocked(sessionId, paneId)
      if (detail?.payload.kind === 'image') {
        for (const item of detail.payload.items) {
          if (item.snapshotted) {
            otherAssetIds.add(item.assetId)
            otherAssetFileNames.add(`${item.assetId}.${ASSET_EXT_BY_MIME[item.mimeType]}`)
          }
        }
      }
    }
    return { otherAssetIds, otherAssetFileNames }
  }

  private async computeTargetPaneExclusiveDiskBytesUnlocked(
    sessionId: string,
    targetPaneId: string,
    otherAssetFileNames: ReadonlySet<string>,
    excludeAssetFileNames?: ReadonlySet<string>,
    existingKind?: SessionPaneKind
  ): Promise<{ oldItemBytes: number; oldExclusiveAssetBytes: number }> {
    const oldItemStat = await fsp.stat(this.itemPath(sessionId, targetPaneId)).catch(() => null)
    const oldItemBytes = oldItemStat?.size ?? 0
    if (existingKind && existingKind !== 'image') {
      return { oldItemBytes, oldExclusiveAssetBytes: 0 }
    }
    let oldExclusiveAssetBytes = 0
    const oldDetail = await this.readItemUnlocked(sessionId, targetPaneId)
    if (oldDetail?.payload.kind === 'image') {
      const seen = new Set<string>()
      for (const item of oldDetail.payload.items) {
        if (!item.snapshotted) continue
        const fname = `${item.assetId}.${ASSET_EXT_BY_MIME[item.mimeType]}`
        if (seen.has(fname)) continue
        seen.add(fname)
        if (otherAssetFileNames.has(fname)) continue
        if (excludeAssetFileNames?.has(fname)) continue
        const st = await fsp.stat(path.join(this.assetsDir(sessionId), fname)).catch(() => null)
        if (st) oldExclusiveAssetBytes += st.size
      }
    }
    return { oldItemBytes, oldExclusiveAssetBytes }
  }

  private collectSnapshottedAssetFileNames(payload: SessionPanePayload): Set<string> {
    const out = new Set<string>()
    if (payload.kind === 'image') {
      for (const item of payload.items) {
        if (item.snapshotted) {
          out.add(`${item.assetId}.${ASSET_EXT_BY_MIME[item.mimeType]}`)
        }
      }
    }
    return out
  }

  private checkAndRecordRateLimit(sessionId: string, isTainted: boolean): boolean {
    const now = Date.now()
    const windowMs = isTainted ? PANE_RATE_LIMIT_WINDOW_MS_UNTRUSTED : PANE_RATE_LIMIT_WINDOW_MS
    const maxOps = isTainted ? PANE_RATE_LIMIT_MAX_OPS_UNTRUSTED : PANE_RATE_LIMIT_MAX_OPS
    const prev = this.rateBuckets.get(sessionId) ?? []
    const active = prev.filter((ts) => now - ts < windowMs)
    if (active.length >= maxOps) {
      this.rateBuckets.set(sessionId, active)
      return false
    }
    active.push(now)
    this.rateBuckets.set(sessionId, active)
    return true
  }

  private emitImmediate(ev: AgentPaneEvent): void {
    if (this.disposed || this.deletingSessions.has(ev.sessionId)) return
    this.onPaneEvent?.(ev)
  }

  private flushPendingAppend(key?: string): void {
    if (key !== undefined) {
      const pending = this.pendingAppendEvents.get(key)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pendingAppendEvents.delete(key)
      if (this.disposed || this.deletingSessions.has(pending.sessionId)) return
      if (pending.deferred || pending.totalBytes > PANE_APPEND_INLINE_MAX_BYTES) {
        this.onPaneEvent?.({
          type: 'pane-updated',
          sessionId: pending.sessionId,
          paneRevision: pending.paneRevision,
          pane: pending.pane,
          ...(pending.focus !== undefined ? { focus: pending.focus } : {}),
          payloadDeferred: true,
          ts: Date.now(),
        })
        return
      }
      let mergedText = ''
      let firstSep: string | undefined
      for (let i = 0; i < pending.chunks.length; i += 1) {
        const ch = pending.chunks[i]
        if (i === 0) {
          firstSep = ch.separator
          mergedText += ch.text
        } else {
          if (ch.separator) mergedText += ch.separator
          mergedText += ch.text
        }
      }
      this.onPaneEvent?.({
        type: 'pane-updated',
        sessionId: pending.sessionId,
        paneRevision: pending.paneRevision,
        pane: pending.pane,
        ...(pending.focus !== undefined ? { focus: pending.focus } : {}),
        appendDelta: {
          expectedBaseRevision: pending.baseRevision,
          text: mergedText,
          ...(firstSep !== undefined ? { separator: firstSep } : {}),
        },
        ts: Date.now(),
      })
      return
    }
    for (const k of Array.from(this.pendingAppendEvents.keys())) {
      this.flushPendingAppend(k)
    }
  }

  private scheduleAppendEvent(input: {
    sessionId: string
    paneId: string
    baseRevision: number
    paneRevision: number
    pane: SessionPaneSummary
    focus?: boolean
    text: string
    separator?: string
  }): void {
    if (this.disposed || this.deletingSessions.has(input.sessionId)) return
    const key = `${input.sessionId}\0${input.paneId}`
    const chunkBytes = utf8ByteLength(input.text) + utf8ByteLength(input.separator ?? '')
    const existing = this.pendingAppendEvents.get(key)
    if (existing) {
      existing.paneRevision = input.paneRevision
      existing.pane = input.pane
      if (input.focus !== undefined) existing.focus = input.focus
      existing.chunks.push({ text: input.text, separator: input.separator })
      existing.totalBytes += chunkBytes
      if (existing.totalBytes > PANE_APPEND_INLINE_MAX_BYTES) {
        existing.deferred = true
      }
      return
    }
    const timer = setTimeout(() => {
      this.flushPendingAppend(key)
    }, PANE_EVENT_COALESCE_MS)
    timer.unref?.()
    this.pendingAppendEvents.set(key, {
      timer,
      sessionId: input.sessionId,
      paneId: input.paneId,
      baseRevision: input.baseRevision,
      paneRevision: input.paneRevision,
      pane: input.pane,
      focus: input.focus,
      chunks: [{ text: input.text, separator: input.separator }],
      totalBytes: chunkBytes,
      deferred: chunkBytes > PANE_APPEND_INLINE_MAX_BYTES,
    })
  }

  private cancelPendingEventsForSessions(sessionIds: ReadonlySet<string>): void {
    for (const [key, pending] of Array.from(this.pendingAppendEvents.entries())) {
      if (!sessionIds.has(pending.sessionId)) continue
      clearTimeout(pending.timer)
      this.pendingAppendEvents.delete(key)
    }
  }

  private async notifyOpenPaneCount(sessionId: string, openPaneCount: number): Promise<void> {
    if (this.disposed || this.deletingSessions.has(sessionId)) return
    await this.sessionStore.updateSessionOpenPaneCount(sessionId, openPaneCount).catch(() => null)
    await Promise.resolve(this.onOpenPaneCountChanged?.(sessionId, openPaneCount)).catch(
      () => undefined
    )
  }

  private async resolveWorkspaceRoot(sessionId: string): Promise<string> {
    const detail = await this.sessionStore.getSessionReadOnly(sessionId).catch(() => null)
    if (detail?.workspaceId) {
      const ws = await this.sessionStore.getWorkspace(detail.workspaceId).catch(() => null)
      if (ws?.rootPath && ws.rootPath.trim()) {
        return path.resolve(ws.rootPath)
      }
    }
    return path.resolve(this.sessionStore.defaultWorkspaceDir)
  }

  private async resolveAllowedReadPath(
    sessionId: string,
    rawPath: string,
    opts?: { allowSessionDirs?: boolean }
  ): Promise<{ ok: true; absPath: string; relPath: string; workspaceRoot: string } | { ok: false; error: string }> {
    const trimmed = rawPath.trim()
    if (!trimmed || trimmed.includes('\0')) {
      return { ok: false, error: '路径为空或含非法字符' }
    }
    const workspaceRoot = await this.resolveWorkspaceRoot(sessionId)
    const candidate = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(workspaceRoot, trimmed)

    const allowedRoots: string[] = [workspaceRoot]
    if (opts?.allowSessionDirs) {
      allowedRoots.push(path.resolve(this.assetsDir(sessionId)))
      allowedRoots.push(path.resolve(this.sessionStore.attachmentsDir, sessionId))
    }

    const realTarget = await resolveRealNormalizedPath(candidate)
    for (const root of allowedRoots) {
      const realRoot = await resolveRealNormalizedPath(root)
      if (isPathWithinBase(realRoot, realTarget)) {
        const relPath = path.relative(realRoot, realTarget).split(path.sep).join('/')
        return {
          ok: true,
          absPath: candidate,
          relPath: relPath && !relPath.startsWith('..') ? relPath : path.basename(realTarget),
          workspaceRoot,
        }
      }
    }
    return {
      ok: false,
      error: `路径越出当前会话工作区白名单: ${rawPath}`,
    }
  }

  private async readBoundedLocalFile(
    absPath: string,
    maxBytes: number,
    opts: { label: string; rejectBinary?: boolean }
  ): Promise<PaneOpResult<{ buffer: Buffer }>> {
    let fh: Awaited<ReturnType<typeof fsp.open>>
    try {
      fh = await fsp.open(absPath, 'r')
    } catch (err) {
      const mapped = mapLocalFsError(err)
      return { ok: false, code: mapped.code, error: mapped.error }
    }
    try {
      const st = await fh.stat()
      if (st.isDirectory()) {
        return {
          ok: false,
          code: 'INVALID_PARAMS',
          error: `目标路径是目录，无法在分栏中预览`,
        }
      }
      if (st.size > maxBytes) {
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `${opts.label}超出上限 ${formatCompactBytes(maxBytes)}`,
        }
      }
      const chunks: Buffer[] = []
      let total = 0
      const chunkSize = Math.min(64 * 1024, Math.max(1, maxBytes + 1))
      while (total <= maxBytes) {
        const remaining = maxBytes + 1 - total
        const allocSize = Math.min(chunkSize, remaining)
        const buf = Buffer.allocUnsafe(allocSize)
        const { bytesRead } = await fh.read(buf, 0, allocSize, total)
        if (bytesRead <= 0) break
        total += bytesRead
        if (total > maxBytes) {
          return {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: `${opts.label}超出上限 ${formatCompactBytes(maxBytes)}`,
          }
        }
        chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead))
      }
      const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)
      if (opts.rejectBinary && buffer.subarray(0, 8192).includes(0)) {
        return {
          ok: false,
          code: 'INVALID_PARAMS',
          error: `二进制文件不支持${opts.label}预览`,
        }
      }
      return { ok: true, buffer }
    } catch (err) {
      const mapped = mapLocalFsError(err)
      return { ok: false, code: mapped.code, error: mapped.error }
    } finally {
      await fh.close().catch(() => undefined)
    }
  }

  private async isSessionTainted(
    sessionId: string,
    callerTrustLevel?: RouterTrustLevel,
    existingPane?: SessionPaneSummary | null
  ): Promise<boolean> {
    if (callerTrustLevel === 'untrusted-trigger') return true
    if (existingPane?.trustLevel === 'untrusted-trigger') return true
    const session = await this.sessionStore.getSessionReadOnly(sessionId).catch(() => null)
    return isSessionUntrustedTainted(session?.messages)
  }

  private async loadGitDiff(
    sessionId: string,
    input: {
      scope?: 'working-tree' | 'staged' | 'range'
      baseRef?: string
      headRef?: string
      paths?: string[]
    },
    maxFiles: number
  ): Promise<PaneOpResult<{ files: SessionPaneDiffFile[]; gitMeta: SessionPaneGitMeta; truncated: boolean }>> {
    const scope = input.scope ?? 'working-tree'
    const workspaceRoot = await this.resolveWorkspaceRoot(sessionId)

    const args: string[] = ['diff', '--no-ext-diff', '--no-textconv']
    if (scope === 'staged') {
      args.push('--cached')
    } else if (scope === 'range') {
      if (!input.baseRef || !isSafeGitRef(input.baseRef)) {
        return {
          ok: false,
          code: 'INVALID_GIT_REF',
          error: `非法的 Git baseRef: ${String(input.baseRef ?? '')}`,
        }
      }
      if (input.headRef !== undefined && !isSafeGitRef(input.headRef)) {
        return {
          ok: false,
          code: 'INVALID_GIT_REF',
          error: `非法的 Git headRef: ${String(input.headRef)}`,
        }
      }
      args.push(input.headRef ? `${input.baseRef.trim()}..${input.headRef.trim()}` : input.baseRef.trim())
    } else {
      if (input.baseRef !== undefined && !isSafeGitRef(input.baseRef)) {
        return {
          ok: false,
          code: 'INVALID_GIT_REF',
          error: `非法的 Git baseRef: ${String(input.baseRef)}`,
        }
      }
      if (input.headRef !== undefined && !isSafeGitRef(input.headRef)) {
        return {
          ok: false,
          code: 'INVALID_GIT_REF',
          error: `非法的 Git headRef: ${String(input.headRef)}`,
        }
      }
    }

    const safePaths: string[] = []
    if (Array.isArray(input.paths) && input.paths.length > 0) {
      for (const p of input.paths) {
        const check = await this.resolveAllowedReadPath(sessionId, p)
        if (!check.ok) {
          return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
        }
        safePaths.push(check.relPath)
      }
    }
    args.push('--', ...safePaths)

    try {
      const { stdout } = await this.gitRunner(args, workspaceRoot)
      const parsed = parseMultiFileUnifiedDiff(stdout, { maxFiles })
      const files: SessionPaneDiffFile[] = parsed.files.map((f) => ({
        path: f.path,
        ...(f.oldPath ? { oldPath: f.oldPath } : {}),
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        unifiedDiff: f.unifiedDiff,
        ...(f.language ? { language: f.language } : {}),
        ...(f.isBinary ? { isBinary: true } : {}),
        ...(f.truncated ? { truncated: true } : {}),
      }))
      return {
        ok: true,
        files,
        truncated: parsed.truncated,
        gitMeta: {
          scope,
          ...(input.baseRef ? { baseRef: input.baseRef.trim() } : {}),
          ...(input.headRef ? { headRef: input.headRef.trim() } : {}),
          ...(safePaths.length > 0 ? { paths: safePaths } : {}),
        },
      }
    } catch (err) {
      return {
        ok: false,
        code: 'GIT_DIFF_FAILED',
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  private async ingestImageItems(
    sessionId: string,
    rawImages: readonly SessionPaneImageInput[],
    isTainted: boolean,
    opts: {
      manifest: StoredManifest
      targetPaneId: string
      blockLocalRead?: boolean
      forceSnapshotWorkspaceImages?: boolean
    }
  ): Promise<PaneOpResult<{ items: SessionPaneImageItem[]; writtenAssetFiles: string[] }>> {
    const blockLocalRead = opts.blockLocalRead ?? isTainted
    const maxImages = isTainted ? MAX_PANE_IMAGES_UNTRUSTED : MAX_PANE_IMAGES
    const maxSingle = isTainted ? MAX_PANE_IMAGE_BYTES_UNTRUSTED : MAX_PANE_IMAGE_BYTES
    const maxTotal = isTainted ? MAX_PANE_IMAGES_TOTAL_BYTES_UNTRUSTED : MAX_PANE_IMAGES_TOTAL_BYTES

    if (rawImages.length === 0) {
      return { ok: false, code: 'INVALID_PARAMS', error: 'image 分栏至少需要 1 张图片' }
    }
    if (rawImages.length > maxImages) {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: `单分栏最多允许 ${maxImages} 张图片`,
      }
    }

    const { otherAssetIds, otherAssetFileNames } = await this.collectOtherReservedAssetsUnlocked(
      sessionId,
      opts.manifest,
      opts.targetPaneId
    )
    const batchUsedAssetIds = new Set<string>()
    const items: SessionPaneImageItem[] = []
    const toWrite: Array<{ path: string; buffer: Buffer }> = []
    const writtenAssetFiles: string[] = []
    let totalBytes = 0

    for (let idx = 0; idx < rawImages.length; idx += 1) {
      const inp = rawImages[idx]
      let assetId =
        inp.assetId &&
        isValidPaneAssetId(inp.assetId) &&
        !otherAssetIds.has(inp.assetId) &&
        !batchUsedAssetIds.has(inp.assetId)
          ? inp.assetId
          : makeAssetId(idx)
      while (otherAssetIds.has(assetId) || batchUsedAssetIds.has(assetId)) {
        assetId = makeAssetId(idx)
      }
      batchUsedAssetIds.add(assetId)

      if (inp.source === 'workspace-file') {
        if (blockLocalRead) {
          return {
            ok: false,
            code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
            error: '不可信触发源禁止读取工作区本地图片',
          }
        }
        const check = await this.resolveAllowedReadPath(sessionId, inp.path ?? '')
        if (!check.ok) {
          return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
        }
        const readRes = await this.readBoundedLocalFile(check.absPath, maxSingle, {
          label: '图片',
          rejectBinary: false,
        })
        if (!readRes.ok) {
          return readRes
        }
        const buf = readRes.buffer
        totalBytes += buf.byteLength
        if (totalBytes > maxTotal) {
          return {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: `单分栏图片总大小超过上限 ${formatCompactBytes(maxTotal)}`,
          }
        }
        const detected = detectImageFormatFromBuffer(buf)
        if (!detected) {
          return {
            ok: false,
            code: 'UNSUPPORTED_IMAGE_FORMAT',
            error: `不支持或已损坏的图片格式（仅允许 png/jpg/webp/gif，拒绝 SVG）: ${inp.path}`,
          }
        }
        const shouldSnapshot =
          inp.snapshot !== false &&
          (opts.forceSnapshotWorkspaceImages === true ||
            buf.byteLength <= MAX_PANE_IMAGE_SNAPSHOT_THRESHOLD_BYTES)
        if (shouldSnapshot) {
          const ext = ASSET_EXT_BY_MIME[detected.mimeType]
          const destPath = path.join(this.assetsDir(sessionId), `${assetId}.${ext}`)
          toWrite.push({ path: destPath, buffer: buf })
        }
        items.push({
          assetId,
          name: sanitizeAttachmentName(inp.name || path.basename(check.absPath), detected.ext),
          ...(inp.caption ? { caption: inp.caption } : {}),
          mimeType: detected.mimeType,
          sizeBytes: buf.byteLength,
          ...(detected.width ? { width: detected.width } : {}),
          ...(detected.height ? { height: detected.height } : {}),
          source: 'workspace-file',
          workspaceRelPath: check.relPath,
          snapshotted: shouldSnapshot,
        })
        continue
      }

      if (inp.source === 'session-attachment') {
        const found = await this.sessionStore.readImageAttachment(
          sessionId,
          inp.attachmentId ?? ''
        )
        if (!found) {
          return {
            ok: false,
            code: 'PATH_OUT_OF_WORKSPACE',
            error: `未找到当前会话图片附件: ${inp.attachmentId}`,
          }
        }
        if (found.buffer.byteLength > maxSingle) {
          return {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: `图片超过单张上限 ${formatCompactBytes(maxSingle)}`,
          }
        }
        totalBytes += found.buffer.byteLength
        if (totalBytes > maxTotal) {
          return {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: `单分栏图片总大小超过上限 ${formatCompactBytes(maxTotal)}`,
          }
        }
        const detected = detectImageFormatFromBuffer(found.buffer)
        if (!detected) {
          return {
            ok: false,
            code: 'UNSUPPORTED_IMAGE_FORMAT',
            error: '会话附件图片格式无效（仅允许 png/jpg/webp/gif）',
          }
        }
        items.push({
          assetId,
          name: sanitizeAttachmentName(inp.name || found.attachment.name, detected.ext),
          ...(inp.caption ? { caption: inp.caption } : {}),
          mimeType: detected.mimeType,
          sizeBytes: found.buffer.byteLength,
          ...(detected.width ? { width: detected.width } : {}),
          ...(detected.height ? { height: detected.height } : {}),
          source: 'session-attachment',
          attachmentId: found.attachment.id,
          snapshotted: false,
        })
        continue
      }

      // pane-asset
      const { base64 } = stripDataUrlPrefix(inp.dataBase64 ?? '')
      if (!base64) {
        return { ok: false, code: 'INVALID_PARAMS', error: 'pane-asset 图片 dataBase64 为空' }
      }
      const buf = Buffer.from(base64, 'base64')
      if (buf.byteLength === 0) {
        return { ok: false, code: 'INVALID_PARAMS', error: 'pane-asset 图片解码后为空' }
      }
      if (buf.byteLength > maxSingle) {
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `图片超过单张上限 ${formatCompactBytes(maxSingle)}`,
        }
      }
      totalBytes += buf.byteLength
      if (totalBytes > maxTotal) {
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `单分栏图片总大小超过上限 ${formatCompactBytes(maxTotal)}`,
        }
      }
      const detected = detectImageFormatFromBuffer(buf)
      if (!detected) {
        return {
          ok: false,
          code: 'UNSUPPORTED_IMAGE_FORMAT',
          error: '不支持或已损坏的图片格式（仅允许 png/jpg/webp/gif，拒绝 SVG）',
        }
      }
      const ext = ASSET_EXT_BY_MIME[detected.mimeType]
      const destPath = path.join(this.assetsDir(sessionId), `${assetId}.${ext}`)
      toWrite.push({ path: destPath, buffer: buf })
      items.push({
        assetId,
        name: sanitizeAttachmentName(inp.name || `image.${ext}`, detected.ext),
        ...(inp.caption ? { caption: inp.caption } : {}),
        mimeType: detected.mimeType,
        sizeBytes: buf.byteLength,
        ...(detected.width ? { width: detected.width } : {}),
        ...(detected.height ? { height: detected.height } : {}),
        source: 'pane-asset',
        snapshotted: true,
      })
    }

    const maxDiskTotal = isTainted
      ? MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED
      : MAX_SESSION_PANES_TOTAL_BYTES
    const curDisk = await this.computeSessionDiskBytesUnlocked(sessionId)
    const { oldItemBytes, oldExclusiveAssetBytes } =
      await this.computeTargetPaneExclusiveDiskBytesUnlocked(
        sessionId,
        opts.targetPaneId,
        otherAssetFileNames
      )
    const pendingWriteBytes = toWrite.reduce((s, w) => s + w.buffer.byteLength, 0)
    if (curDisk - oldExclusiveAssetBytes - oldItemBytes + pendingWriteBytes > maxDiskTotal) {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: `会话分栏总存储超出上限 ${formatCompactBytes(maxDiskTotal)}，请先清理旧分栏`,
      }
    }

    for (const w of toWrite) {
      await writeAtomicBinary(w.path, w.buffer)
      writtenAssetFiles.push(w.path)
    }

    return { ok: true, items, writtenAssetFiles }
  }

  private async buildPayloadFromOpenInput(
    sessionId: string,
    input: SessionPaneOpenInput,
    isTainted: boolean,
    ctx: {
      manifest: StoredManifest
      targetPaneId: string
      blockLocalRead?: boolean
      contentTainted?: boolean
      forceSnapshotWorkspaceImages?: boolean
    }
  ): Promise<PaneOpResult<{ payload: SessionPanePayload }>> {
    const blockLocalRead = ctx.blockLocalRead ?? isTainted
    const contentTainted = ctx.contentTainted ?? isTainted
    const maxText = isTainted ? MAX_PANE_TEXT_BYTES_UNTRUSTED : MAX_PANE_TEXT_BYTES
    const maxDiffFiles = isTainted ? MAX_PANE_DIFF_FILES_UNTRUSTED : MAX_PANE_DIFF_FILES

    if (input.kind === 'markdown') {
      let content = input.content ?? ''
      let resolvedFilePath: string | undefined
      let snapshotted: boolean | undefined
      if (input.filePath) {
        if (blockLocalRead) {
          return {
            ok: false,
            code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
            error: '不可信触发源禁止读取工作区本地 Markdown 文件',
          }
        }
        const check = await this.resolveAllowedReadPath(sessionId, input.filePath)
        if (!check.ok) {
          return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
        }
        resolvedFilePath = check.relPath
        if (input.content === undefined) {
          const readRes = await this.readBoundedLocalFile(check.absPath, maxText, {
            label: 'markdown 文件',
            rejectBinary: true,
          })
          if (!readRes.ok) {
            return readRes
          }
          content = readRes.buffer.toString('utf8')
          snapshotted = input.snapshot !== false
        }
      }
      if (contentTainted) {
        content = stripExternalHttpImagesFromMarkdown(content)
      }
      if (utf8ByteLength(content) > maxText) {
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `markdown 内容超出上限 ${formatCompactBytes(maxText)}`,
        }
      }
      return {
        ok: true,
        payload: {
          kind: 'markdown',
          content,
          ...(input.tocEnabled !== undefined
            ? { tocEnabled: input.tocEnabled }
            : resolvedFilePath
              ? { tocEnabled: true }
              : {}),
          ...(resolvedFilePath ? { filePath: resolvedFilePath } : {}),
          ...(input.highlightLines ? { highlightLines: input.highlightLines } : {}),
          ...(snapshotted !== undefined ? { snapshotted } : {}),
        },
      }
    }

    if (input.kind === 'code') {
      let code = input.code ?? ''
      let resolvedFilePath: string | undefined
      let snapshotted: boolean | undefined
      if (input.filePath) {
        if (blockLocalRead) {
          return {
            ok: false,
            code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
            error: '不可信触发源禁止读取工作区本地代码文件',
          }
        }
        const check = await this.resolveAllowedReadPath(sessionId, input.filePath)
        if (!check.ok) {
          return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
        }
        resolvedFilePath = check.relPath
        if (input.code === undefined) {
          const readRes = await this.readBoundedLocalFile(check.absPath, maxText, {
            label: '代码文件',
            rejectBinary: true,
          })
          if (!readRes.ok) {
            return readRes
          }
          code = readRes.buffer.toString('utf8')
          snapshotted = input.snapshot !== false
        }
      }
      if (utf8ByteLength(code) > maxText) {
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `code 内容超出上限 ${formatCompactBytes(maxText)}`,
        }
      }
      const language = input.language ?? inferCodeLanguageFromPath(resolvedFilePath)
      return {
        ok: true,
        payload: {
          kind: 'code',
          code,
          ...(language ? { language } : {}),
          ...(resolvedFilePath ? { filePath: resolvedFilePath } : {}),
          ...(input.highlightLines ? { highlightLines: input.highlightLines } : {}),
          ...(snapshotted !== undefined ? { snapshotted } : {}),
        },
      }
    }

    if (input.kind === 'image') {
      const res = await this.ingestImageItems(sessionId, input.images ?? [], isTainted, {
        ...ctx,
        blockLocalRead,
      })
      if (!res.ok) return res
      return {
        ok: true,
        payload: {
          kind: 'image',
          mode: input.imageMode ?? (res.items.length > 1 ? 'gallery' : 'single'),
          items: res.items,
        },
      }
    }

    if (input.kind === 'diff') {
      const diffSource =
        input.diffSource ??
        (input.before !== undefined || input.after !== undefined
          ? 'before-after'
          : input.unifiedDiff !== undefined
            ? 'inline'
            : 'git')
      const viewMode = input.diffViewMode ?? 'unified'

      if (diffSource === 'git') {
        if (blockLocalRead) {
          return {
            ok: false,
            code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
            error: '不可信触发源禁止读取本地 Git Diff',
          }
        }
        const gitRes = await this.loadGitDiff(
          sessionId,
          {
            scope: input.gitScope,
            baseRef: input.baseRef,
            headRef: input.headRef,
            paths: input.paths,
          },
          maxDiffFiles
        )
        if (!gitRes.ok) return gitRes
        return {
          ok: true,
          payload: {
            kind: 'diff',
            source: 'git',
            viewMode,
            gitMeta: gitRes.gitMeta,
            files: gitRes.files,
            ...(gitRes.truncated ? { truncated: true } : {}),
          },
        }
      }

      const rawDiff =
        diffSource === 'before-after'
          ? buildUnifiedDiffFromBeforeAfter(
              input.before ?? '',
              input.after ?? '',
              input.filePath ?? 'file'
            )
          : (input.unifiedDiff ?? '')
      if (utf8ByteLength(rawDiff) > maxText) {
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `diff 内容超出上限 ${formatCompactBytes(maxText)}`,
        }
      }
      const parsed = parseMultiFileUnifiedDiff(rawDiff, { maxFiles: maxDiffFiles })
      const files: SessionPaneDiffFile[] = parsed.files.map((f) => ({
        path: f.path,
        ...(f.oldPath ? { oldPath: f.oldPath } : {}),
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        unifiedDiff: f.unifiedDiff,
        ...(f.language ? { language: f.language } : {}),
        ...(f.isBinary ? { isBinary: true } : {}),
        ...(f.truncated ? { truncated: true } : {}),
      }))
      return {
        ok: true,
        payload: {
          kind: 'diff',
          source: diffSource,
          viewMode,
          files,
          ...(parsed.truncated ? { truncated: true } : {}),
        },
      }
    }

    // structured
    const format = input.format ?? 'json'
    const check = validateStructuredPaneData(format, input.data)
    if (!check.ok) {
      return { ok: false, code: 'INVALID_PARAMS', error: check.error }
    }
    const serialized = JSON.stringify(check.data) ?? ''
    if (utf8ByteLength(serialized) > maxText) {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: `structured 数据超出上限 ${formatCompactBytes(maxText)}`,
      }
    }
    return {
      ok: true,
      payload: {
        kind: 'structured',
        format,
        data: check.data,
      },
    }
  }

  async listPanes(sessionId: string): Promise<SessionPaneListResult> {
    if (!isValidSessionId(sessionId) || this.deletingSessions.has(sessionId)) {
      return { sessionId, paneRevision: 0, panes: [] }
    }
    const manifest = await this.readManifestUnlocked(sessionId)
    const recentlyClosed: SessionPaneClosedSummary[] = (manifest.recentlyClosed ?? []).map(
      (rec) => ({
        id: rec.paneId,
        title: rec.title || rec.paneId,
        kind: rec.kind ?? 'markdown',
        closedAt: rec.closedAt,
      })
    )
    return {
      sessionId,
      paneRevision: manifest.paneRevision,
      panes: manifest.panes.map((p) => ({ ...p })),
      ...(recentlyClosed.length > 0 ? { recentlyClosed } : {}),
    }
  }

  async getPane(
    sessionId: string,
    paneId: string,
    opts?: SessionPaneGetOptions
  ): Promise<SessionPaneDetail | null> {
    if (!isValidSessionId(sessionId) || !isValidPaneId(paneId) || this.deletingSessions.has(sessionId)) {
      return null
    }
    const manifest = await this.readManifestUnlocked(sessionId)
    if (!manifest.panes.some((p) => p.id === paneId)) return null
    const detail = await this.readItemUnlocked(sessionId, paneId)
    if (!detail) return null
    if (
      detail.payload.kind === 'diff' &&
      typeof opts?.fileIndex === 'number' &&
      Number.isInteger(opts.fileIndex) &&
      opts.fileIndex >= 0 &&
      opts.fileIndex < detail.payload.files.length
    ) {
      const targetIdx = opts.fileIndex
      return {
        ...detail,
        payload: {
          ...detail.payload,
          files: detail.payload.files.map((f, idx) =>
            idx === targetIdx ? f : { ...f, unifiedDiff: '' }
          ),
        },
      }
    }
    return detail
  }

  async openPane(
    sessionId: string,
    rawInput: SessionPaneOpenInput,
    opts?: { trustLevel?: RouterTrustLevel; userInitiated?: boolean }
  ): Promise<PaneOpResult<{ pane: SessionPaneSummary; paneRevision: number; focus: boolean }>> {
    if (!isValidSessionId(sessionId) || this.deletingSessions.has(sessionId)) {
      return { ok: false, code: 'INVALID_PARAMS', error: '会话无效或正在删除' }
    }
    const checked = validateWithSchema(SessionPaneOpenInputSchema, rawInput)
    if (!checked.ok) {
      return { ok: false, code: 'INVALID_PARAMS', error: checked.error }
    }
    const input = checked.data as SessionPaneOpenInput

    return this.enqueue(sessionId, async () => {
      if (this.deletingSessions.has(sessionId)) {
        return { ok: false, code: 'INVALID_PARAMS', error: '会话正在删除' }
      }
      const manifest = await this.readManifestUnlocked(sessionId)
      const paneId = input.paneId ?? makePaneId()
      const existingIdx = manifest.panes.findIndex((p) => p.id === paneId)
      const existingSummary = existingIdx >= 0 ? manifest.panes[existingIdx] : null
      const sessionOrPaneTainted = await this.isSessionTainted(
        sessionId,
        opts?.trustLevel,
        existingSummary
      )
      const isUserInitiated = opts?.userInitiated === true
      const blockLocalRead = sessionOrPaneTainted && !isUserInitiated
      const contentTainted =
        sessionOrPaneTainted && !(isUserInitiated && isDirectWorkspaceFileOpenInput(input))
      const enforceUntrustedQuotas = blockLocalRead

      if (!this.checkAndRecordRateLimit(sessionId, enforceUntrustedQuotas)) {
        return { ok: false, code: 'PANE_RATE_LIMITED', error: '分栏操作过于频繁，请稍后重试' }
      }

      const maxOpen = enforceUntrustedQuotas ? MAX_OPEN_PANES_UNTRUSTED : MAX_OPEN_PANES_PER_SESSION
      if (existingIdx < 0 && manifest.panes.length >= maxOpen) {
        return {
          ok: false,
          code: 'MAX_OPEN_PANES_REACHED',
          error: `当前会话活跃分栏已达上限（${maxOpen}），请先关闭不需要的分栏或复用已有 paneId`,
        }
      }

      const built = await this.buildPayloadFromOpenInput(sessionId, input, enforceUntrustedQuotas, {
        manifest,
        targetPaneId: paneId,
        blockLocalRead,
        contentTainted,
        forceSnapshotWorkspaceImages: isUserInitiated && sessionOrPaneTainted,
      })
      if (!built.ok) return built

      const maxDisk = enforceUntrustedQuotas
        ? MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED
        : MAX_SESSION_PANES_TOTAL_BYTES
      const now = Date.now()
      const detail: SessionPaneDetail = {
        id: paneId,
        sessionId,
        title: input.title,
        kind: built.payload.kind,
        status: 'ready',
        revision: existingSummary ? existingSummary.revision + 1 : 1,
        order: existingSummary ? existingSummary.order : manifest.panes.length,
        ...(input.pinned !== undefined
          ? { pinned: input.pinned }
          : existingSummary?.pinned !== undefined
            ? { pinned: existingSummary.pinned }
            : {}),
        unread: true,
        ...(contentTainted ? { trustLevel: 'untrusted-trigger' as const } : {}),
        sourceHint: deriveSourceHint(built.payload),
        approxBytes: computePayloadApproxBytes(built.payload),
        createdAt: existingSummary?.createdAt ?? now,
        updatedAt: now,
        payload: built.payload,
      }

      const curDisk = await this.computeSessionDiskBytesUnlocked(sessionId)
      const existingKind = existingSummary?.kind
      const needImageAssetCheck =
        existingKind === 'image' ||
        built.payload.kind === 'image' ||
        Boolean(manifest.recentlyClosed?.some((r) => r.paneId === paneId && r.kind === 'image'))
      const { oldItemBytes, oldExclusiveAssetBytes: unoverwrittenOldAssetBytes } =
        needImageAssetCheck
          ? await (async () => {
              const { otherAssetFileNames } = await this.collectOtherReservedAssetsUnlocked(
                sessionId,
                manifest,
                paneId
              )
              const newAssetFileNames = this.collectSnapshottedAssetFileNames(built.payload)
              return this.computeTargetPaneExclusiveDiskBytesUnlocked(
                sessionId,
                paneId,
                otherAssetFileNames,
                newAssetFileNames,
                existingKind
              )
            })()
          : await this.computeTargetPaneExclusiveDiskBytesUnlocked(
              sessionId,
              paneId,
              new Set(),
              undefined,
              existingKind
            )
      const serializedItemBytes = utf8ByteLength(JSON.stringify(detail))
      if (curDisk - oldItemBytes - unoverwrittenOldAssetBytes + serializedItemBytes > maxDisk) {
        await this.gcOrphanFilesUnlocked(sessionId, manifest)
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `会话分栏总存储超出上限 ${formatCompactBytes(maxDisk)}`,
        }
      }

      await this.writeItemUnlocked(detail)
      const summary = buildSummaryFromDetail(detail)
      const prevCount = manifest.panes.length
      if (existingIdx >= 0) {
        manifest.panes[existingIdx] = summary
      } else {
        manifest.panes.push(summary)
      }
      // 若覆盖了曾位于软保留栈的同 ID 分栏，移出软保留栈
      let removedClosedImage = false
      if (manifest.recentlyClosed) {
        removedClosedImage = manifest.recentlyClosed.some(
          (r) => r.paneId === paneId && r.kind === 'image'
        )
        manifest.recentlyClosed = manifest.recentlyClosed.filter((r) => r.paneId !== paneId)
      }
      manifest.paneRevision += 1
      await this.writeManifestUnlocked(manifest)
      if (existingKind === 'image' || removedClosedImage) {
        await this.gcOrphanFilesUnlocked(sessionId, manifest)
      }

      if (manifest.panes.length !== prevCount) {
        await this.notifyOpenPaneCount(sessionId, manifest.panes.length)
      }

      const effectiveFocus = isUserInitiated
        ? input.focus !== false
        : contentTainted
          ? false
          : input.focus !== false
      this.emitImmediate({
        type: 'pane-opened',
        sessionId,
        paneRevision: manifest.paneRevision,
        pane: summary,
        focus: effectiveFocus,
        ...(input.placement ? { placement: input.placement } : {}),
        ts: now,
      })

      return { ok: true, pane: summary, paneRevision: manifest.paneRevision, focus: effectiveFocus }
    })
  }

  async openFilePane(
    sessionId: string,
    rawInput: SessionPaneOpenFileInput
  ): Promise<SessionPaneOpenResult> {
    if (!isValidSessionId(sessionId) || this.deletingSessions.has(sessionId)) {
      return {
        ok: false,
        paneRevision: 0,
        errorCode: 'INVALID_PARAMS',
        error: '会话无效或正在删除',
      }
    }
    const checked = validateWithSchema(SessionPaneOpenFileInputSchema, rawInput)
    if (!checked.ok) {
      return {
        ok: false,
        paneRevision: 0,
        errorCode: 'INVALID_PARAMS',
        error: checked.error,
      }
    }
    const input = checked.data
    let check:
      | { ok: true; absPath: string; relPath: string; workspaceRoot: string }
      | { ok: false; error: string }
    if (!path.isAbsolute(input.filePath) && input.baseFilePath) {
      const baseCheck = await this.resolveAllowedReadPath(sessionId, input.baseFilePath)
      const isExplicitRel =
        input.filePath.startsWith('./') ||
        input.filePath.startsWith('../') ||
        input.filePath.startsWith('.\\') ||
        input.filePath.startsWith('..\\')
      if (baseCheck.ok) {
        const baseDir = path.dirname(baseCheck.absPath)
        const relCandidate = path.resolve(baseDir, input.filePath)
        if (isExplicitRel) {
          check = await this.resolveAllowedReadPath(sessionId, relCandidate)
        } else {
          const siblingCheck = await this.resolveAllowedReadPath(sessionId, relCandidate)
          if (siblingCheck.ok) {
            const sibStat = await fsp.stat(siblingCheck.absPath).catch(() => null)
            check = sibStat?.isFile()
              ? siblingCheck
              : await this.resolveAllowedReadPath(sessionId, input.filePath)
          } else {
            check = await this.resolveAllowedReadPath(sessionId, input.filePath)
          }
        }
      } else {
        check = await this.resolveAllowedReadPath(sessionId, input.filePath)
      }
    } else {
      check = await this.resolveAllowedReadPath(sessionId, input.filePath)
    }
    if (!check.ok) {
      return {
        ok: false,
        paneRevision: 0,
        errorCode: 'PATH_OUT_OF_WORKSPACE',
        error: check.error,
      }
    }
    let st: Awaited<ReturnType<typeof fsp.stat>>
    try {
      st = await fsp.stat(check.absPath)
    } catch (err) {
      const isNotFound = (err as NodeJS.ErrnoException)?.code === 'ENOENT'
      return {
        ok: false,
        paneRevision: 0,
        errorCode: isNotFound ? 'FILE_NOT_FOUND' : 'PATH_OUT_OF_WORKSPACE',
        error: isNotFound ? `未找到文件: ${check.relPath}` : String(err),
      }
    }
    if (st.isDirectory()) {
      return {
        ok: false,
        paneRevision: 0,
        errorCode: 'INVALID_PARAMS',
        error: `目标路径是目录，无法在分栏中预览: ${check.relPath}`,
      }
    }

    const paneId = input.paneId ?? buildDeterministicFilePaneId(check.relPath)
    const baseName = path.basename(check.relPath)
    const title = (input.title?.trim() || baseName || 'file').slice(0, 64)
    const dot = baseName.lastIndexOf('.')
    const ext = dot >= 0 ? baseName.slice(dot + 1).toLowerCase() : ''
    const isImageExt =
      ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp' || ext === 'gif'
    const earlyMaxBytes = isImageExt ? MAX_PANE_IMAGE_BYTES : MAX_PANE_TEXT_BYTES
    if (st.size > earlyMaxBytes) {
      const manifest = await this.readManifestUnlocked(sessionId).catch(() => ({ paneRevision: 0 }))
      return {
        ok: false,
        paneRevision: manifest.paneRevision,
        errorCode: 'PAYLOAD_TOO_LARGE',
        error: `${isImageExt ? '图片' : '文件'}超出上限 ${formatCompactBytes(earlyMaxBytes)}`,
      }
    }

    let res: PaneOpResult<{ pane: SessionPaneSummary; paneRevision: number; focus: boolean }>
    if (isImageExt) {
      res = await this.openPane(
        sessionId,
        {
          paneId,
          title,
          kind: 'image',
          focus: true,
          images: [{ source: 'workspace-file', path: check.relPath, name: baseName }],
        },
        { userInitiated: true }
      )
    } else if (ext === 'md' || ext === 'mdx' || ext === 'markdown') {
      const highlightLines: [number, number] | undefined = input.startLine
        ? [input.startLine, Math.max(input.startLine, input.endLine ?? input.startLine)]
        : undefined
      res = await this.openPane(
        sessionId,
        {
          paneId,
          title,
          kind: 'markdown',
          focus: true,
          filePath: check.relPath,
          tocEnabled: true,
          ...(highlightLines ? { highlightLines } : {}),
        },
        { userInitiated: true }
      )
    } else {
      const highlightLines: [number, number] | undefined = input.startLine
        ? [input.startLine, Math.max(input.startLine, input.endLine ?? input.startLine)]
        : undefined
      res = await this.openPane(
        sessionId,
        {
          paneId,
          title,
          kind: 'code',
          focus: true,
          filePath: check.relPath,
          ...(highlightLines ? { highlightLines } : {}),
        },
        { userInitiated: true }
      )
    }
    if (!res.ok) {
      const manifest = await this.readManifestUnlocked(sessionId).catch(() => ({ paneRevision: 0 }))
      return {
        ok: false,
        paneRevision: manifest.paneRevision,
        errorCode: res.code,
        error: res.error,
      }
    }
    return {
      ok: true,
      pane: res.pane,
      paneRevision: res.paneRevision,
      focus: res.focus,
    }
  }

  async updatePane(
    sessionId: string,
    rawInput: SessionPaneUpdateInput,
    opts?: { trustLevel?: RouterTrustLevel; userInitiated?: boolean }
  ): Promise<PaneOpResult<{ pane: SessionPaneSummary; paneRevision: number; focus?: boolean }>> {
    if (!isValidSessionId(sessionId) || this.deletingSessions.has(sessionId)) {
      return { ok: false, code: 'INVALID_PARAMS', error: '会话无效或正在删除' }
    }
    const checked = validateWithSchema(SessionPaneUpdateInputSchema, rawInput)
    if (!checked.ok) {
      return { ok: false, code: 'INVALID_PARAMS', error: checked.error }
    }
    const input = checked.data as SessionPaneUpdateInput

    return this.enqueue(sessionId, async () => {
      if (this.deletingSessions.has(sessionId)) {
        return { ok: false, code: 'INVALID_PARAMS', error: '会话正在删除' }
      }
      const manifest = await this.readManifestUnlocked(sessionId)
      const idx = manifest.panes.findIndex((p) => p.id === input.paneId)
      if (idx < 0) {
        return { ok: false, code: 'PANE_NOT_FOUND', error: `未找到分栏: ${input.paneId}` }
      }
      const existingSummary = manifest.panes[idx]
      const isTainted =
        opts?.userInitiated === true && existingSummary.trustLevel !== 'untrusted-trigger'
          ? false
          : await this.isSessionTainted(sessionId, opts?.trustLevel, existingSummary)

      if (!this.checkAndRecordRateLimit(sessionId, isTainted)) {
        return { ok: false, code: 'PANE_RATE_LIMITED', error: '分栏操作过于频繁，请稍后重试' }
      }
      if (
        input.expectedRevision !== undefined &&
        existingSummary.revision !== input.expectedRevision
      ) {
        return {
          ok: false,
          code: 'REVISION_CONFLICT',
          error: `分栏版本冲突（期望 ${input.expectedRevision}，当前 ${existingSummary.revision}）`,
          currentRevision: existingSummary.revision,
        }
      }

      const existing = await this.readItemUnlocked(sessionId, input.paneId)
      if (!existing) {
        return { ok: false, code: 'PANE_NOT_FOUND', error: `分栏数据丢失: ${input.paneId}` }
      }

      const op = input.op ?? 'replace'
      const maxText = isTainted ? MAX_PANE_TEXT_BYTES_UNTRUSTED : MAX_PANE_TEXT_BYTES
      const maxDiffFiles = isTainted ? MAX_PANE_DIFF_FILES_UNTRUSTED : MAX_PANE_DIFF_FILES
      let nextPayload: SessionPanePayload = existing.payload
      let appendDelta: { text: string; separator?: string } | null = null
      let shouldGcAssets = false

      if (op === 'meta') {
        if (existing.payload.kind === 'markdown' && input.tocEnabled !== undefined) {
          nextPayload = { ...existing.payload, tocEnabled: input.tocEnabled }
        } else if (existing.payload.kind === 'image' && input.imageMode) {
          nextPayload = { ...existing.payload, mode: input.imageMode }
        } else if (existing.payload.kind === 'diff' && input.diffViewMode) {
          nextPayload = { ...existing.payload, viewMode: input.diffViewMode }
        }
      } else if (op === 'refresh') {
        if (isTainted) {
          return {
            ok: false,
            code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
            error: '不可信触发源分栏禁止刷新本地文件或 Git Diff',
          }
        }
        if (existing.payload.kind === 'diff' && existing.payload.source === 'git') {
          const gitRes = await this.loadGitDiff(
            sessionId,
            {
              scope: existing.payload.gitMeta?.scope,
              baseRef: existing.payload.gitMeta?.baseRef,
              headRef: existing.payload.gitMeta?.headRef,
              paths: existing.payload.gitMeta?.paths,
            },
            maxDiffFiles
          )
          if (!gitRes.ok) return gitRes
          nextPayload = {
            ...existing.payload,
            files: gitRes.files,
            gitMeta: gitRes.gitMeta,
            ...(gitRes.truncated ? { truncated: true } : { truncated: undefined }),
          }
        } else if (existing.payload.kind === 'markdown' && existing.payload.filePath) {
          const check = await this.resolveAllowedReadPath(sessionId, existing.payload.filePath)
          if (!check.ok) {
            return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
          }
          const readRes = await this.readBoundedLocalFile(check.absPath, maxText, {
            label: 'markdown 文件',
            rejectBinary: true,
          })
          if (!readRes.ok) return readRes
          nextPayload = { ...existing.payload, content: readRes.buffer.toString('utf8') }
        } else if (existing.payload.kind === 'code' && existing.payload.filePath) {
          const check = await this.resolveAllowedReadPath(sessionId, existing.payload.filePath)
          if (!check.ok) {
            return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
          }
          const readRes = await this.readBoundedLocalFile(check.absPath, maxText, {
            label: '代码文件',
            rejectBinary: true,
          })
          if (!readRes.ok) return readRes
          nextPayload = { ...existing.payload, code: readRes.buffer.toString('utf8') }
        } else if (existing.payload.kind === 'image') {
          const refreshedItems: SessionPaneImageItem[] = []
          const pendingWrites: Array<{ path: string; buffer: Buffer }> = []
          const replacedOldFileNames = new Set<string>()
          let totalBytes = 0
          for (const item of existing.payload.items) {
            if (item.source === 'workspace-file' && item.workspaceRelPath) {
              const check = await this.resolveAllowedReadPath(sessionId, item.workspaceRelPath)
              if (!check.ok) {
                return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
              }
              const readRes = await this.readBoundedLocalFile(check.absPath, MAX_PANE_IMAGE_BYTES, {
                label: '图片',
                rejectBinary: false,
              })
              if (!readRes.ok) return readRes
              const buf = readRes.buffer
              totalBytes += buf.byteLength
              if (totalBytes > MAX_PANE_IMAGES_TOTAL_BYTES) {
                return {
                  ok: false,
                  code: 'PAYLOAD_TOO_LARGE',
                  error: `单分栏图片总大小超过上限 ${formatCompactBytes(MAX_PANE_IMAGES_TOTAL_BYTES)}`,
                }
              }
              const detected = detectImageFormatFromBuffer(buf)
              if (!detected) {
                return {
                  ok: false,
                  code: 'UNSUPPORTED_IMAGE_FORMAT',
                  error: `图片格式已变更或不受支持: ${item.workspaceRelPath}`,
                }
              }
              if (item.snapshotted) {
                const oldExt = ASSET_EXT_BY_MIME[item.mimeType]
                replacedOldFileNames.add(`${item.assetId}.${oldExt}`)
                const ext = ASSET_EXT_BY_MIME[detected.mimeType]
                pendingWrites.push({
                  path: path.join(this.assetsDir(sessionId), `${item.assetId}.${ext}`),
                  buffer: buf,
                })
              }
              refreshedItems.push({
                ...item,
                mimeType: detected.mimeType,
                sizeBytes: buf.byteLength,
                ...(detected.width ? { width: detected.width } : {}),
                ...(detected.height ? { height: detected.height } : {}),
              })
            } else {
              totalBytes += item.sizeBytes || 0
              if (totalBytes > MAX_PANE_IMAGES_TOTAL_BYTES) {
                return {
                  ok: false,
                  code: 'PAYLOAD_TOO_LARGE',
                  error: `单分栏图片总大小超过上限 ${formatCompactBytes(MAX_PANE_IMAGES_TOTAL_BYTES)}`,
                }
              }
              refreshedItems.push(item)
            }
          }
          if (pendingWrites.length > 0) {
            const { otherAssetFileNames } = await this.collectOtherReservedAssetsUnlocked(
              sessionId,
              manifest,
              input.paneId
            )
            let reclaimableBytes = 0
            for (const fname of replacedOldFileNames) {
              if (otherAssetFileNames.has(fname)) continue
              const st = await fsp.stat(path.join(this.assetsDir(sessionId), fname)).catch(() => null)
              if (st) reclaimableBytes += st.size
            }
            const curDisk = await this.computeSessionDiskBytesUnlocked(sessionId)
            const pendingWriteBytes = pendingWrites.reduce((s, w) => s + w.buffer.byteLength, 0)
            if (curDisk - reclaimableBytes + pendingWriteBytes > MAX_SESSION_PANES_TOTAL_BYTES) {
              return {
                ok: false,
                code: 'PAYLOAD_TOO_LARGE',
                error: `会话分栏总存储超出上限 ${formatCompactBytes(MAX_SESSION_PANES_TOTAL_BYTES)}`,
              }
            }
            for (const w of pendingWrites) {
              await writeAtomicBinary(w.path, w.buffer)
            }
            shouldGcAssets = true
          }
          nextPayload = { ...existing.payload, items: refreshedItems }
        }
      } else if (op === 'append') {
        if (existing.payload.kind !== 'markdown' && existing.payload.kind !== 'code') {
          return {
            ok: false,
            code: 'INVALID_PARAMS',
            error: `分栏类型 ${existing.payload.kind} 不支持 append 操作`,
          }
        }
        const rawChunk =
          existing.payload.kind === 'markdown'
            ? (input.content ?? '')
            : (input.code ?? input.content ?? '')
        const chunk =
          existing.payload.kind === 'markdown' && isTainted
            ? stripExternalHttpImagesFromMarkdown(rawChunk)
            : rawChunk
        const sep = input.separator ?? ''
        if (existing.payload.kind === 'markdown') {
          const nextContent = existing.payload.content
            ? `${existing.payload.content}${sep}${chunk}`
            : chunk
          if (utf8ByteLength(nextContent) > maxText) {
            return {
              ok: false,
              code: 'PAYLOAD_TOO_LARGE',
              error: `markdown 内容超出上限 ${formatCompactBytes(maxText)}`,
            }
          }
          nextPayload = {
            ...existing.payload,
            content: nextContent,
            ...(input.tocEnabled !== undefined ? { tocEnabled: input.tocEnabled } : {}),
          }
        } else {
          const nextCode = existing.payload.code ? `${existing.payload.code}${sep}${chunk}` : chunk
          if (utf8ByteLength(nextCode) > maxText) {
            return {
              ok: false,
              code: 'PAYLOAD_TOO_LARGE',
              error: `code 内容超出上限 ${formatCompactBytes(maxText)}`,
            }
          }
          nextPayload = { ...existing.payload, code: nextCode }
        }
        appendDelta = { text: chunk, ...(sep ? { separator: sep } : {}) }
      } else if (op === 'patch') {
        if (existing.payload.kind !== 'markdown' && existing.payload.kind !== 'code') {
          return {
            ok: false,
            code: 'INVALID_PARAMS',
            error: `分栏类型 ${existing.payload.kind} 不支持 patch 操作`,
          }
        }
        const oldText = input.oldText
        if (!oldText) {
          return { ok: false, code: 'INVALID_PARAMS', error: 'patch 操作缺少 oldText' }
        }
        const rawNew = input.newText ?? ''
        const newText =
          existing.payload.kind === 'markdown' && isTainted
            ? stripExternalHttpImagesFromMarkdown(rawNew)
            : rawNew
        const source =
          existing.payload.kind === 'markdown' ? existing.payload.content : existing.payload.code
        const occurrences = source.split(oldText).length - 1
        if (occurrences === 0) {
          return {
            ok: false,
            code: 'PATCH_TARGET_NOT_FOUND',
            error: 'patch 未匹配到目标文本',
          }
        }
        if (occurrences > 1 && input.replaceAll !== true) {
          return {
            ok: false,
            code: 'PATCH_TARGET_AMBIGUOUS',
            error: `patch 命中 ${occurrences} 处相同文本，请提供更长上下文或设 replaceAll: true`,
          }
        }
        const updated =
          input.replaceAll === true
            ? source.split(oldText).join(newText)
            : source.replace(oldText, () => newText)
        if (utf8ByteLength(updated) > maxText) {
          return {
            ok: false,
            code: 'PAYLOAD_TOO_LARGE',
            error: `更新后内容超出上限 ${formatCompactBytes(maxText)}`,
          }
        }
        nextPayload =
          existing.payload.kind === 'markdown'
            ? { ...existing.payload, content: updated }
            : { ...existing.payload, code: updated }
      } else {
        // replace
        if (existing.payload.kind === 'markdown') {
          let content = input.content ?? existing.payload.content
          let filePath = existing.payload.filePath
          if (input.filePath && input.content === undefined) {
            if (isTainted) {
              return {
                ok: false,
                code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
                error: '不可信触发源禁止读取工作区本地 Markdown 文件',
              }
            }
            const check = await this.resolveAllowedReadPath(sessionId, input.filePath)
            if (!check.ok) return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
            filePath = check.relPath
            const readRes = await this.readBoundedLocalFile(check.absPath, maxText, {
              label: 'markdown 文件',
              rejectBinary: true,
            })
            if (!readRes.ok) return readRes
            content = readRes.buffer.toString('utf8')
          }
          if (isTainted) content = stripExternalHttpImagesFromMarkdown(content)
          if (utf8ByteLength(content) > maxText) {
            return {
              ok: false,
              code: 'PAYLOAD_TOO_LARGE',
              error: `markdown 内容超出上限 ${formatCompactBytes(maxText)}`,
            }
          }
          nextPayload = {
            ...existing.payload,
            content,
            ...(filePath ? { filePath } : {}),
            ...(input.tocEnabled !== undefined ? { tocEnabled: input.tocEnabled } : {}),
          }
        } else if (existing.payload.kind === 'code') {
          let code = input.code ?? input.content ?? existing.payload.code
          let filePath = existing.payload.filePath
          if (input.filePath && input.code === undefined && input.content === undefined) {
            if (isTainted) {
              return {
                ok: false,
                code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
                error: '不可信触发源禁止读取工作区本地代码文件',
              }
            }
            const check = await this.resolveAllowedReadPath(sessionId, input.filePath)
            if (!check.ok) return { ok: false, code: 'PATH_OUT_OF_WORKSPACE', error: check.error }
            filePath = check.relPath
            const readRes = await this.readBoundedLocalFile(check.absPath, maxText, {
              label: '代码文件',
              rejectBinary: true,
            })
            if (!readRes.ok) return readRes
            code = readRes.buffer.toString('utf8')
          }
          if (utf8ByteLength(code) > maxText) {
            return {
              ok: false,
              code: 'PAYLOAD_TOO_LARGE',
              error: `code 内容超出上限 ${formatCompactBytes(maxText)}`,
            }
          }
          nextPayload = {
            ...existing.payload,
            code,
            ...(input.language ? { language: input.language } : {}),
            ...(filePath ? { filePath } : {}),
            ...(input.highlightLines ? { highlightLines: input.highlightLines } : {}),
          }
        } else if (existing.payload.kind === 'image') {
          if (input.images) {
            const res = await this.ingestImageItems(sessionId, input.images, isTainted, {
              manifest,
              targetPaneId: input.paneId,
            })
            if (!res.ok) return res
            shouldGcAssets = true
            nextPayload = {
              kind: 'image',
              mode: input.imageMode ?? existing.payload.mode,
              items: res.items,
            }
          } else if (input.imageMode) {
            nextPayload = { ...existing.payload, mode: input.imageMode }
          }
        } else if (existing.payload.kind === 'diff') {
          const built = await this.buildPayloadFromOpenInput(
            sessionId,
            {
              title: input.title ?? existing.title,
              kind: 'diff',
              diffSource: input.diffSource ?? existing.payload.source,
              diffViewMode: input.diffViewMode ?? existing.payload.viewMode,
              unifiedDiff: input.unifiedDiff,
              before: input.before,
              after: input.after,
              gitScope: input.gitScope ?? existing.payload.gitMeta?.scope,
              baseRef: input.baseRef ?? existing.payload.gitMeta?.baseRef,
              headRef: input.headRef ?? existing.payload.gitMeta?.headRef,
              paths: input.paths ?? existing.payload.gitMeta?.paths,
            },
            isTainted,
            { manifest, targetPaneId: input.paneId }
          )
          if (!built.ok) return built
          nextPayload = built.payload
        } else {
          const format = input.format ?? existing.payload.format
          const rawData = input.data !== undefined ? input.data : existing.payload.data
          const check = validateStructuredPaneData(format, rawData)
          if (!check.ok) return { ok: false, code: 'INVALID_PARAMS', error: check.error }
          if (utf8ByteLength(JSON.stringify(check.data) ?? '') > maxText) {
            return {
              ok: false,
              code: 'PAYLOAD_TOO_LARGE',
              error: `structured 数据超出上限 ${formatCompactBytes(maxText)}`,
            }
          }
          nextPayload = { kind: 'structured', format, data: check.data }
        }
      }

      // P1-1: 污点会话在落盘前对最终完整 markdown 正文统一执行二次剥离（防分块 append/patch 拼接逃逸）
      if (isTainted && nextPayload.kind === 'markdown') {
        const sanitized = stripExternalHttpImagesFromMarkdown(nextPayload.content)
        if (sanitized !== nextPayload.content) {
          nextPayload = { ...nextPayload, content: sanitized }
        }
      }

      const now = Date.now()
      const baseRevision = existing.revision
      const nextDetail: SessionPaneDetail = {
        ...existing,
        title: input.title ?? existing.title,
        pinned: input.pinned !== undefined ? input.pinned : existing.pinned,
        revision: baseRevision + 1,
        unread: true,
        ...(isTainted ? { trustLevel: 'untrusted-trigger' as const } : {}),
        sourceHint: deriveSourceHint(nextPayload),
        approxBytes: computePayloadApproxBytes(nextPayload),
        updatedAt: now,
        payload: nextPayload,
      }

      const maxDisk = isTainted
        ? MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED
        : MAX_SESSION_PANES_TOTAL_BYTES
      const curDisk = await this.computeSessionDiskBytesUnlocked(sessionId)
      const { otherAssetFileNames } =
        existing.kind === 'image'
          ? await this.collectOtherReservedAssetsUnlocked(sessionId, manifest, input.paneId)
          : { otherAssetFileNames: new Set<string>() }
      const newAssetFileNames = this.collectSnapshottedAssetFileNames(nextPayload)
      const { oldItemBytes, oldExclusiveAssetBytes: unoverwrittenOldAssetBytes } =
        await this.computeTargetPaneExclusiveDiskBytesUnlocked(
          sessionId,
          input.paneId,
          otherAssetFileNames,
          newAssetFileNames,
          existing.kind
        )
      const serializedItemBytes = utf8ByteLength(JSON.stringify(nextDetail))
      if (curDisk - oldItemBytes - unoverwrittenOldAssetBytes + serializedItemBytes > maxDisk) {
        await this.gcOrphanFilesUnlocked(sessionId, manifest)
        return {
          ok: false,
          code: 'PAYLOAD_TOO_LARGE',
          error: `会话分栏总存储超出上限 ${formatCompactBytes(maxDisk)}`,
        }
      }

      await this.writeItemUnlocked(nextDetail)
      const summary = buildSummaryFromDetail(nextDetail)
      manifest.panes[idx] = summary
      manifest.paneRevision += 1
      await this.writeManifestUnlocked(manifest)
      if (shouldGcAssets) {
        await this.gcOrphanFilesUnlocked(sessionId, manifest)
      }

      const effectiveFocus = isTainted ? false : input.focus
      if (op === 'append' && appendDelta && !(isTainted && nextPayload.kind === 'markdown')) {
        this.scheduleAppendEvent({
          sessionId,
          paneId: input.paneId,
          baseRevision,
          paneRevision: manifest.paneRevision,
          pane: summary,
          focus: effectiveFocus,
          text: appendDelta.text,
          separator: appendDelta.separator,
        })
      } else {
        this.flushPendingAppend(`${sessionId}\0${input.paneId}`)
        this.emitImmediate({
          type: 'pane-updated',
          sessionId,
          paneRevision: manifest.paneRevision,
          pane: summary,
          ...(effectiveFocus !== undefined ? { focus: effectiveFocus } : {}),
          payloadDeferred: true,
          ts: now,
        })
      }

      return {
        ok: true,
        pane: summary,
        paneRevision: manifest.paneRevision,
        ...(effectiveFocus !== undefined ? { focus: effectiveFocus } : {}),
      }
    })
  }

  async refreshPane(
    sessionId: string,
    paneId: string,
    opts?: { userInitiated?: boolean }
  ): Promise<SessionPaneDetail | null> {
    const res = await this.updatePane(sessionId, { paneId, op: 'refresh' }, opts)
    if (!res.ok) {
      if (res.code === 'UNTRUSTED_LOCAL_READ_FORBIDDEN') {
        throw Object.assign(new Error(res.error), { code: res.code })
      }
      return null
    }
    return this.getPane(sessionId, paneId)
  }

  async closePane(sessionId: string, input: SessionPaneCloseInput): Promise<SessionPaneCloseResult> {
    if (!isValidSessionId(sessionId) || this.deletingSessions.has(sessionId)) {
      return {
        ok: false,
        paneRevision: 0,
        closedIds: [],
        errorCode: 'INVALID_PARAMS',
        error: '会话无效或正在删除',
      }
    }
    const checked = validateWithSchema(SessionPaneCloseInputSchema, input)
    if (!checked.ok) {
      return {
        ok: false,
        paneRevision: 0,
        closedIds: [],
        errorCode: 'INVALID_PARAMS',
        error: checked.error,
      }
    }

    return this.enqueue(sessionId, async () => {
      const manifest = await this.readManifestUnlocked(sessionId)
      const closedIds: string[] = []
      const now = Date.now()

      if (checked.data.all) {
        for (const p of manifest.panes) {
          closedIds.push(p.id)
          this.flushPendingAppend(`${sessionId}\0${p.id}`)
        }
        manifest.panes = []
        // closeAll 清空软保留栈并触发孤儿资产 GC
        manifest.recentlyClosed = []
      } else {
        const targetId = checked.data.paneId!
        const idx = manifest.panes.findIndex((p) => p.id === targetId)
        if (idx < 0) {
          return {
            ok: false,
            paneRevision: manifest.paneRevision,
            closedIds: [],
            errorCode: 'PANE_NOT_FOUND',
            error: `未找到分栏: ${targetId}`,
          }
        }
        this.flushPendingAppend(`${sessionId}\0${targetId}`)
        const closedSummary = manifest.panes.splice(idx, 1)[0]
        closedIds.push(targetId)

        const closedDetail = await this.readItemUnlocked(sessionId, targetId)
        const snapItems =
          closedDetail?.payload.kind === 'image'
            ? closedDetail.payload.items.filter((it) => it.snapshotted)
            : []
        const assetIds = snapItems.map((it) => it.assetId)
        const assetFileNames = snapItems.map(
          (it) => `${it.assetId}.${ASSET_EXT_BY_MIME[it.mimeType]}`
        )
        const prevClosed = (manifest.recentlyClosed ?? []).filter((r) => r.paneId !== targetId)
        prevClosed.unshift({
          paneId: targetId,
          closedAt: now,
          assetIds,
          assetFileNames,
          title: closedDetail?.title ?? closedSummary?.title ?? targetId,
          kind: closedDetail?.kind ?? closedSummary?.kind ?? 'markdown',
        })
        manifest.recentlyClosed = prevClosed.slice(0, MAX_RECENTLY_CLOSED_PANES)
      }

      manifest.paneRevision += 1
      await this.writeManifestUnlocked(manifest)
      await this.gcOrphanFilesUnlocked(sessionId, manifest)
      await this.notifyOpenPaneCount(sessionId, manifest.panes.length)

      this.emitImmediate({
        type: 'pane-closed',
        sessionId,
        paneRevision: manifest.paneRevision,
        paneIds: closedIds,
        ts: now,
      })

      return { ok: true, paneRevision: manifest.paneRevision, closedIds }
    })
  }

  async restoreClosedPane(sessionId: string, paneId?: string): Promise<SessionPaneRestoreResult> {
    if (!isValidSessionId(sessionId) || this.deletingSessions.has(sessionId)) {
      return {
        ok: false,
        paneRevision: 0,
        errorCode: 'INVALID_PARAMS',
        error: '会话无效或正在删除',
      }
    }
    return this.enqueue(sessionId, async () => {
      const manifest = await this.readManifestUnlocked(sessionId)
      const list = manifest.recentlyClosed ?? []
      if (list.length === 0) {
        return {
          ok: false,
          paneRevision: manifest.paneRevision,
          errorCode: 'PANE_NOT_FOUND',
          error: '没有可恢复的最近关闭分栏',
        }
      }
      const targetIdx = paneId ? list.findIndex((r) => r.paneId === paneId) : 0
      if (targetIdx < 0) {
        return {
          ok: false,
          paneRevision: manifest.paneRevision,
          errorCode: 'PANE_NOT_FOUND',
          error: `未找到最近关闭分栏: ${paneId}`,
        }
      }
      const rec = list[targetIdx]
      const detail = await this.readItemUnlocked(sessionId, rec.paneId)
      if (!detail) {
        manifest.recentlyClosed = list.filter((_, i) => i !== targetIdx)
        await this.writeManifestUnlocked(manifest)
        return {
          ok: false,
          paneRevision: manifest.paneRevision,
          errorCode: 'PANE_NOT_FOUND',
          error: '分栏快照已丢失，无法恢复',
        }
      }
      const isTainted = await this.isSessionTainted(sessionId, undefined, detail)
      const maxOpen = isTainted ? MAX_OPEN_PANES_UNTRUSTED : MAX_OPEN_PANES_PER_SESSION
      const existingIdx = manifest.panes.findIndex((p) => p.id === rec.paneId)
      if (existingIdx < 0 && manifest.panes.length >= maxOpen) {
        return {
          ok: false,
          paneRevision: manifest.paneRevision,
          errorCode: 'MAX_OPEN_PANES_REACHED',
          error: `当前会话活跃分栏已达上限（${maxOpen}），请先关闭其他分栏后再恢复`,
        }
      }

      const now = Date.now()
      let nextPayload: SessionPanePayload = detail.payload
      if (isTainted && nextPayload.kind === 'markdown') {
        const sanitized = stripExternalHttpImagesFromMarkdown(nextPayload.content)
        if (sanitized !== nextPayload.content) {
          nextPayload = { ...nextPayload, content: sanitized }
        }
      }
      const nextDetail: SessionPaneDetail = {
        ...detail,
        order: existingIdx >= 0 ? manifest.panes[existingIdx].order : manifest.panes.length,
        unread: false,
        updatedAt: now,
        sourceHint: deriveSourceHint(nextPayload),
        approxBytes: computePayloadApproxBytes(nextPayload),
        payload: nextPayload,
        ...(isTainted ? { trustLevel: 'untrusted-trigger' as const } : {}),
      }
      if (isTainted) {
        const curDisk = await this.computeSessionDiskBytesUnlocked(sessionId)
        const oldItemStat = await fsp.stat(this.itemPath(sessionId, rec.paneId)).catch(() => null)
        const oldItemBytes = oldItemStat?.size ?? 0
        const nextItemBytes = utf8ByteLength(JSON.stringify(nextDetail))
        if (curDisk - oldItemBytes + nextItemBytes > MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED) {
          return {
            ok: false,
            paneRevision: manifest.paneRevision,
            errorCode: 'PAYLOAD_TOO_LARGE',
            error: `不可信会话分栏总存储超出上限 ${formatCompactBytes(MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED)}，无法恢复`,
          }
        }
      }
      const summary = buildSummaryFromDetail(nextDetail)
      await this.writeItemUnlocked(nextDetail)
      if (existingIdx >= 0) {
        manifest.panes[existingIdx] = summary
      } else {
        manifest.panes.push(summary)
      }
      manifest.recentlyClosed = list.filter((_, i) => i !== targetIdx)
      manifest.paneRevision += 1
      await this.writeManifestUnlocked(manifest)
      await this.notifyOpenPaneCount(sessionId, manifest.panes.length)

      const effectiveFocus = !isTainted
      this.emitImmediate({
        type: 'pane-opened',
        sessionId,
        paneRevision: manifest.paneRevision,
        pane: summary,
        focus: effectiveFocus,
        ts: now,
      })
      return {
        ok: true,
        pane: summary,
        paneRevision: manifest.paneRevision,
        focus: effectiveFocus,
      }
    })
  }

  async reorderPanes(
    sessionId: string,
    orderedPaneIds: readonly string[]
  ): Promise<SessionPaneReorderResult> {
    if (!isValidSessionId(sessionId) || this.deletingSessions.has(sessionId)) {
      return {
        ok: false,
        paneRevision: 0,
        panes: [],
        errorCode: 'INVALID_PARAMS',
        error: '会话无效或正在删除',
      }
    }
    return this.enqueue(sessionId, async () => {
      const manifest = await this.readManifestUnlocked(sessionId)
      const byId = new Map(manifest.panes.map((p) => [p.id, p]))
      if (
        orderedPaneIds.length !== manifest.panes.length ||
        new Set(orderedPaneIds).size !== manifest.panes.length ||
        orderedPaneIds.some((id) => !byId.has(id))
      ) {
        return {
          ok: false,
          paneRevision: manifest.paneRevision,
          panes: manifest.panes,
          errorCode: 'INVALID_PARAMS',
          error: 'orderedPaneIds 与当前活跃分栏集合不匹配',
        }
      }
      manifest.panes = orderedPaneIds.map((id, idx) => ({ ...byId.get(id)!, order: idx }))
      manifest.paneRevision += 1
      await this.writeManifestUnlocked(manifest)
      this.emitImmediate({
        type: 'pane-reordered',
        sessionId,
        paneRevision: manifest.paneRevision,
        orderedPaneIds: [...orderedPaneIds],
        ts: Date.now(),
      })
      return {
        ok: true,
        paneRevision: manifest.paneRevision,
        panes: manifest.panes.map((p) => ({ ...p })),
      }
    })
  }

  async setPanePinned(
    sessionId: string,
    paneId: string,
    pinned: boolean
  ): Promise<SessionPaneSummary | null> {
    const res = await this.updatePane(sessionId, { paneId, op: 'meta', pinned: Boolean(pinned) })
    return res.ok ? res.pane : null
  }

  async readPaneAsset(
    sessionId: string,
    paneId: string,
    assetId: string,
    opts?: SessionPaneReadAssetOptions
  ): Promise<SessionPaneAssetResult> {
    if (
      !isValidSessionId(sessionId) ||
      !isValidPaneId(paneId) ||
      !isValidPaneAssetId(assetId) ||
      this.deletingSessions.has(sessionId)
    ) {
      return null
    }
    const manifest = await this.readManifestUnlocked(sessionId)
    const paneSummary = manifest.panes.find((p) => p.id === paneId)
    if (!paneSummary) return null
    const detail = await this.readItemUnlocked(sessionId, paneId)
    if (!detail || detail.payload.kind !== 'image') return null
    const item = detail.payload.items.find((it) => it.assetId === assetId)
    if (!item) return null

    let buffer: Buffer
    if (item.snapshotted) {
      const ext = ASSET_EXT_BY_MIME[item.mimeType]
      const filePath = path.resolve(this.assetsDir(sessionId), `${item.assetId}.${ext}`)
      const allowedBase = path.resolve(this.assetsDir(sessionId))
      if (!filePath.startsWith(`${allowedBase}${path.sep}`)) return null
      try {
        buffer = await fsp.readFile(filePath)
      } catch {
        return null
      }
    } else if (item.source === 'session-attachment' && item.attachmentId) {
      const found = await this.sessionStore.readImageAttachment(sessionId, item.attachmentId)
      if (!found) return null
      buffer = found.buffer
    } else if (item.source === 'workspace-file' && item.workspaceRelPath) {
      if (await this.isSessionTainted(sessionId, undefined, paneSummary)) {
        return {
          errorCode: 'UNTRUSTED_LOCAL_READ_FORBIDDEN',
          error: '不可信触发源分栏禁止读取工作区本地图片',
        }
      }
      const check = await this.resolveAllowedReadPath(sessionId, item.workspaceRelPath)
      if (!check.ok) {
        return { errorCode: 'PATH_OUT_OF_WORKSPACE', error: check.error }
      }
      const readRes = await this.readBoundedLocalFile(check.absPath, MAX_PANE_IMAGE_BYTES, {
        label: '图片',
        rejectBinary: false,
      })
      if (!readRes.ok) {
        if (readRes.code === 'FILE_NOT_FOUND') return null
        return { errorCode: readRes.code, error: readRes.error }
      }
      buffer = readRes.buffer
    } else {
      return null
    }

    const detected = detectImageFormatFromBuffer(buffer)
    if (!detected) {
      return {
        errorCode: 'UNSUPPORTED_IMAGE_FORMAT',
        error: '图片格式不受支持或已损坏',
      }
    }

    const maxEdgePx =
      typeof opts?.maxEdgePx === 'number' && Number.isFinite(opts.maxEdgePx) && opts.maxEdgePx > 0
        ? Math.round(opts.maxEdgePx)
        : undefined

    // 远程降采样模式（传入 maxEdgePx 时启用保真与 1.2 MiB dataUrl 硬预算）
    if (maxEdgePx !== undefined) {
      const maxDim = Math.max(detected.width ?? 0, detected.height ?? 0)
      const fitsDimension = maxDim > 0 && maxDim <= maxEdgePx
      const fitsRawBypass = buffer.byteLength <= PANE_REMOTE_ASSET_RAW_BYPASS_BYTES
      const rawDataUrl = `data:${detected.mimeType};base64,${buffer.toString('base64')}`
      if (
        fitsDimension &&
        fitsRawBypass &&
        utf8ByteLength(rawDataUrl) <= PANE_REMOTE_ASSET_MAX_DATA_URL_BYTES
      ) {
        return {
          mimeType: detected.mimeType,
          sizeBytes: buffer.byteLength,
          ...(detected.width ? { width: detected.width } : {}),
          ...(detected.height ? { height: detected.height } : {}),
          dataUrl: rawDataUrl,
          resized: false,
        }
      }
      const resizer = this.getResizer()
      if (resizer) {
        const resized = await resizer({
          buffer,
          mimeType: detected.mimeType,
          maxEdgePx,
          maxBytes: PANE_REMOTE_ASSET_RAW_BYPASS_BYTES,
        })
        if (resized) {
          const resizedDataUrl = `data:${resized.mimeType};base64,${resized.buffer.toString('base64')}`
          if (utf8ByteLength(resizedDataUrl) <= PANE_REMOTE_ASSET_MAX_DATA_URL_BYTES) {
            return {
              mimeType: resized.mimeType,
              sizeBytes: resized.buffer.byteLength,
              width: resized.width,
              height: resized.height,
              dataUrl: resizedDataUrl,
              resized: true,
            }
          }
        }
      }
      if (utf8ByteLength(rawDataUrl) <= PANE_REMOTE_ASSET_MAX_DATA_URL_BYTES) {
        return {
          mimeType: detected.mimeType,
          sizeBytes: buffer.byteLength,
          ...(detected.width ? { width: detected.width } : {}),
          ...(detected.height ? { height: detected.height } : {}),
          dataUrl: rawDataUrl,
          resized: false,
        }
      }
      return {
        errorCode: 'REMOTE_ASSET_TOO_LARGE',
        error: '图片超过远程传输上限（1.2 MiB），请在桌面端查看原图',
      }
    }

    return {
      mimeType: detected.mimeType,
      sizeBytes: buffer.byteLength,
      ...(detected.width ? { width: detected.width } : {}),
      ...(detected.height ? { height: detected.height } : {}),
      dataUrl: `data:${detected.mimeType};base64,${buffer.toString('base64')}`,
      resized: false,
    }
  }

  /**
   * 批量物理删除会话分栏目录：
   * 严格顺序：标记销毁 → 取消 48ms 节流 timer → 清理缓存/限频 → 串行队列尾部 `fsp.rm`。
   */
  async deleteSessions(sessionIds: readonly string[]): Promise<void> {
    const validIds = Array.from(new Set(sessionIds.filter(isValidSessionId)))
    if (validIds.length === 0) return
    const idSet = new Set(validIds)

    for (const sid of validIds) {
      this.deletingSessions.add(sid)
    }
    this.cancelPendingEventsForSessions(idSet)
    for (const sid of validIds) {
      this.manifestCache.delete(sid)
      this.rateBuckets.delete(sid)
    }

    try {
      await Promise.allSettled(
        validIds.map((sid) =>
          this.enqueue(sid, async () => {
            await fsp.rm(this.sessionPaneDir(sid), { recursive: true, force: true }).catch(() => undefined)
          })
        )
      )
    } finally {
      for (const sid of validIds) {
        this.deletingSessions.delete(sid)
      }
    }
  }

  dispose(): void {
    this.disposed = true
    for (const pending of this.pendingAppendEvents.values()) {
      clearTimeout(pending.timer)
    }
    this.pendingAppendEvents.clear()
  }
}
