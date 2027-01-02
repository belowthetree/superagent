export const MAX_OPEN_PANES_PER_SESSION = 8
export const MAX_OPEN_PANES_UNTRUSTED = 2

export const MAX_PANE_TEXT_BYTES = 512 * 1024
export const MAX_PANE_TEXT_BYTES_UNTRUSTED = 128 * 1024

export const MAX_PANE_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_PANE_IMAGE_BYTES_UNTRUSTED = 4 * 1024 * 1024

export const MAX_PANE_IMAGES = 12
export const MAX_PANE_IMAGES_UNTRUSTED = 4

export const MAX_PANE_IMAGES_TOTAL_BYTES = 24 * 1024 * 1024
export const MAX_PANE_IMAGES_TOTAL_BYTES_UNTRUSTED = 8 * 1024 * 1024

export const MAX_PANE_IMAGE_SNAPSHOT_THRESHOLD_BYTES = 4 * 1024 * 1024

export const MAX_PANE_DIFF_FILES = 50
export const MAX_PANE_DIFF_FILES_UNTRUSTED = 10

export const MAX_PANE_MERMAID_CHARS = 32 * 1024
export const MAX_PANE_MERMAID_CHARS_UNTRUSTED = 16 * 1024

export const MAX_SESSION_PANES_TOTAL_BYTES = 64 * 1024 * 1024
export const MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED = 16 * 1024 * 1024

export const MAX_RECENTLY_CLOSED_PANES = 5

export const PANE_RATE_LIMIT_WINDOW_MS = 10_000
export const PANE_RATE_LIMIT_MAX_OPS = 20
export const PANE_RATE_LIMIT_WINDOW_MS_UNTRUSTED = 60_000
export const PANE_RATE_LIMIT_MAX_OPS_UNTRUSTED = 6

export const PANE_APPEND_INLINE_MAX_BYTES = 16 * 1024
export const PANE_EVENT_COALESCE_MS = 48

export const PANE_REMOTE_BUDGET_BYTES = 512 * 1024
export const PANE_REMOTE_ASSET_MAX_DATA_URL_BYTES = Math.floor(1.2 * 1024 * 1024)
export const PANE_REMOTE_ASSET_RAW_BYPASS_BYTES = 900 * 1024

export const PANE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
export const PANE_ASSET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/
export const PANE_GIT_REF_RE = /^[a-zA-Z0-9._/^~@-]{1,128}$/

export const PANE_ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

export type SessionPaneImageMimeType = (typeof PANE_ALLOWED_IMAGE_MIME_TYPES)[number]

export type SessionPaneKind = 'markdown' | 'image' | 'diff' | 'code' | 'structured'

export type SessionPanePlacement = 'auto' | 'tab' | 'split-right' | 'maximize'

export type SessionPaneStatus = 'ready' | 'streaming' | 'error'

export type SessionPaneImageSource = 'workspace-file' | 'session-attachment' | 'pane-asset'

export type SessionPaneStructuredFormat = 'json' | 'table' | 'log'

export type SessionPaneDiffSource = 'inline' | 'before-after' | 'git'

export type SessionPaneDiffViewMode = 'unified' | 'split'

export type SessionPaneGitScope = 'working-tree' | 'staged' | 'range'

export type SessionPaneImageMode = 'single' | 'gallery' | 'compare'

export type SessionPaneUpdateOp = 'replace' | 'append' | 'patch' | 'meta' | 'refresh'

export type SessionPaneErrorCode =
  | 'INVALID_PARAMS'
  | 'CROSS_SESSION_FORBIDDEN'
  | 'PANE_NOT_FOUND'
  | 'MAX_OPEN_PANES_REACHED'
  | 'PATCH_TARGET_NOT_FOUND'
  | 'PATCH_TARGET_AMBIGUOUS'
  | 'REVISION_CONFLICT'
  | 'PATH_OUT_OF_WORKSPACE'
  | 'UNSUPPORTED_IMAGE_FORMAT'
  | 'UNTRUSTED_LOCAL_READ_FORBIDDEN'
  | 'PANE_RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_GIT_REF'
  | 'GIT_DIFF_FAILED'
  | 'REMOTE_ASSET_TOO_LARGE'
  | 'FILE_NOT_FOUND'

export interface SessionPaneSummary {
  id: string
  sessionId: string
  title: string
  kind: SessionPaneKind
  status: SessionPaneStatus
  revision: number
  order: number
  pinned?: boolean
  unread?: boolean
  trustLevel?: 'trusted-user' | 'untrusted-trigger'
  sourceHint?: string
  approxBytes: number
  createdAt: number
  updatedAt: number
}

export interface SessionPaneImageItem {
  assetId: string
  name: string
  caption?: string
  mimeType: SessionPaneImageMimeType
  sizeBytes: number
  width?: number
  height?: number
  source: SessionPaneImageSource
  /** 若未做快照拷贝，仅记录受控相对路径，供 refresh 与按需读取 */
  workspaceRelPath?: string
  /** 若引用会话附件，记录 attachmentId */
  attachmentId?: string
  /** 是否已快照落盘于 panes/<sessionId>/assets/ */
  snapshotted?: boolean
}

export interface SessionPaneDiffFile {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  unifiedDiff: string
  language?: string
  isBinary?: boolean
  truncated?: boolean
}

export interface SessionPaneGitMeta {
  scope: SessionPaneGitScope
  baseRef?: string
  headRef?: string
  paths?: string[]
}

export type SessionPanePayload =
  | {
      kind: 'markdown'
      content: string
      tocEnabled?: boolean
      filePath?: string
      highlightLines?: [number, number]
      snapshotted?: boolean
    }
  | {
      kind: 'code'
      code: string
      language?: string
      filePath?: string
      highlightLines?: [number, number]
      snapshotted?: boolean
    }
  | {
      kind: 'image'
      mode: SessionPaneImageMode
      items: SessionPaneImageItem[]
    }
  | {
      kind: 'diff'
      source: SessionPaneDiffSource
      viewMode: SessionPaneDiffViewMode
      gitMeta?: SessionPaneGitMeta
      files: SessionPaneDiffFile[]
      truncated?: boolean
    }
  | {
      kind: 'structured'
      format: SessionPaneStructuredFormat
      data: unknown
    }

export interface SessionPaneDetail extends SessionPaneSummary {
  payload: SessionPanePayload
}

export interface SessionPaneManifest {
  version: 1
  sessionId: string
  paneRevision: number
  panes: SessionPaneSummary[]
}

export interface SessionPaneClosedSummary {
  id: string
  title: string
  kind: SessionPaneKind
  closedAt: number
}

export interface SessionPaneListResult {
  sessionId: string
  paneRevision: number
  panes: SessionPaneSummary[]
  recentlyClosed?: SessionPaneClosedSummary[]
}

export type SessionPaneLayoutMode = 'split' | 'drawer' | 'segmented'

export const PANE_LAYOUT_BREAKPOINTS = {
  segmentedMaxExclusive: 720,
  splitMin: 960,
  dualSplitMin: 1360,
  minChatWidthPx: 360,
  minPaneWidthPx: 320,
  minDualSlotWidthPx: 280,
  maxPaneWidthRatio: 0.68,
  defaultPaneWidthRatio: 0.46,
  diffSplitMinWidthPx: 560,
} as const

export function resolvePaneLayoutMode(containerWidth: number): SessionPaneLayoutMode {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 'split'
  if (containerWidth < PANE_LAYOUT_BREAKPOINTS.segmentedMaxExclusive) return 'segmented'
  if (containerWidth < PANE_LAYOUT_BREAKPOINTS.splitMin) return 'drawer'
  return 'split'
}

export function canUseDualPaneSplit(containerWidth: number): boolean {
  return Number.isFinite(containerWidth) && containerWidth >= PANE_LAYOUT_BREAKPOINTS.dualSplitMin
}

export function clampPaneWidthPx(containerWidth: number, desiredRatio: number): number {
  const safeRatio = Number.isFinite(desiredRatio)
    ? Math.max(0.2, Math.min(PANE_LAYOUT_BREAKPOINTS.maxPaneWidthRatio, desiredRatio))
    : PANE_LAYOUT_BREAKPOINTS.defaultPaneWidthRatio
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return PANE_LAYOUT_BREAKPOINTS.minPaneWidthPx
  }
  const maxByChat = Math.max(
    PANE_LAYOUT_BREAKPOINTS.minPaneWidthPx,
    containerWidth - PANE_LAYOUT_BREAKPOINTS.minChatWidthPx
  )
  const maxByRatio = Math.max(
    PANE_LAYOUT_BREAKPOINTS.minPaneWidthPx,
    Math.floor(containerWidth * PANE_LAYOUT_BREAKPOINTS.maxPaneWidthRatio)
  )
  const upper = Math.min(maxByChat, maxByRatio)
  const desired = Math.round(containerWidth * safeRatio)
  return Math.max(PANE_LAYOUT_BREAKPOINTS.minPaneWidthPx, Math.min(upper, desired))
}

export interface SessionPaneOpenFileInput {
  filePath: string
  baseFilePath?: string
  startLine?: number
  endLine?: number
  title?: string
  paneId?: string
}

export type SessionPaneOpenResult =
  | {
      ok: true
      pane: SessionPaneSummary
      paneRevision: number
      focus: boolean
    }
  | {
      ok: false
      paneRevision: number
      errorCode: SessionPaneErrorCode
      error: string
    }

export type SessionPaneRestoreResult =
  | {
      ok: true
      pane: SessionPaneSummary
      paneRevision: number
      focus: boolean
    }
  | {
      ok: false
      paneRevision: number
      errorCode: SessionPaneErrorCode
      error: string
    }

export interface SessionPaneImageInput {
  source: SessionPaneImageSource
  path?: string
  attachmentId?: string
  dataBase64?: string
  assetId?: string
  name?: string
  caption?: string
  snapshot?: boolean
}

export interface SessionPaneOpenInput {
  paneId?: string
  title: string
  kind: SessionPaneKind
  placement?: SessionPanePlacement
  focus?: boolean
  pinned?: boolean
  // markdown
  content?: string
  tocEnabled?: boolean
  // code
  code?: string
  language?: string
  filePath?: string
  highlightLines?: [number, number]
  snapshot?: boolean
  // image
  imageMode?: SessionPaneImageMode
  images?: SessionPaneImageInput[]
  // diff
  diffSource?: SessionPaneDiffSource
  unifiedDiff?: string
  before?: string
  after?: string
  gitScope?: SessionPaneGitScope
  baseRef?: string
  headRef?: string
  paths?: string[]
  diffViewMode?: SessionPaneDiffViewMode
  // structured
  format?: SessionPaneStructuredFormat
  data?: unknown
}

export interface SessionPaneUpdateInput {
  paneId: string
  op?: SessionPaneUpdateOp
  expectedRevision?: number
  title?: string
  pinned?: boolean
  focus?: boolean
  tocEnabled?: boolean
  content?: string
  code?: string
  language?: string
  filePath?: string
  highlightLines?: [number, number]
  separator?: string
  oldText?: string
  newText?: string
  replaceAll?: boolean
  imageMode?: SessionPaneImageMode
  images?: SessionPaneImageInput[]
  diffSource?: SessionPaneDiffSource
  diffViewMode?: SessionPaneDiffViewMode
  unifiedDiff?: string
  before?: string
  after?: string
  gitScope?: SessionPaneGitScope
  baseRef?: string
  headRef?: string
  paths?: string[]
  format?: SessionPaneStructuredFormat
  data?: unknown
}

export interface SessionPaneCloseInput {
  paneId?: string
  all?: boolean
}

export interface SessionPaneGetOptions {
  fileIndex?: number
  maxBytes?: number
}

export interface SessionPaneReadAssetOptions {
  maxEdgePx?: number
}

export interface SessionPaneAssetData {
  mimeType: SessionPaneImageMimeType
  sizeBytes: number
  width?: number
  height?: number
  dataUrl: string
  resized?: boolean
}

export type SessionPaneAssetResult =
  | SessionPaneAssetData
  | {
      errorCode: SessionPaneErrorCode
      error: string
    }
  | null

export interface SessionPaneCloseResult {
  ok: boolean
  paneRevision: number
  closedIds: string[]
  errorCode?: SessionPaneErrorCode
  error?: string
}

export interface SessionPaneReorderResult {
  ok: boolean
  paneRevision: number
  panes: SessionPaneSummary[]
  errorCode?: SessionPaneErrorCode
  error?: string
}

export type AgentPaneEvent =
  | {
      type: 'pane-opened'
      sessionId: string
      paneRevision: number
      pane: SessionPaneSummary
      focus: boolean
      placement?: SessionPanePlacement
      ts: number
    }
  | {
      type: 'pane-updated'
      sessionId: string
      paneRevision: number
      pane: SessionPaneSummary
      focus?: boolean
      appendDelta?: { expectedBaseRevision: number; text: string; separator?: string }
      payloadDeferred?: boolean
      ts: number
    }
  | {
      type: 'pane-closed'
      sessionId: string
      paneRevision: number
      paneIds: string[]
      ts: number
    }
  | {
      type: 'pane-reordered'
      sessionId: string
      paneRevision: number
      orderedPaneIds: string[]
      ts: number
    }

const sharedTextEncoder = new TextEncoder()

export function utf8ByteLength(text: string): number {
  return sharedTextEncoder.encode(text).byteLength
}

export function isValidPaneId(id: string): boolean {
  return (
    typeof id === 'string' &&
    PANE_ID_RE.test(id) &&
    !id.includes('..') &&
    !id.includes('/') &&
    !id.includes('\\')
  )
}

export function isValidPaneAssetId(id: string): boolean {
  return (
    typeof id === 'string' &&
    PANE_ASSET_ID_RE.test(id) &&
    !id.includes('..') &&
    !id.includes('/') &&
    !id.includes('\\')
  )
}

export function isSafeGitRef(ref: string): boolean {
  if (typeof ref !== 'string') return false
  const trimmed = ref.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('-')) return false
  if (trimmed.includes('..') || trimmed.includes('\0') || trimmed.includes('@{')) return false
  if (trimmed.endsWith('.') || trimmed.endsWith('.lock') || trimmed.endsWith('/')) return false
  return PANE_GIT_REF_RE.test(trimmed)
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  colon: ':',
  sol: '/',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  tab: '\t',
  newline: '\n',
  nbsp: ' ',
}

function decodeHtmlEntitiesForUrlCheck(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);?/g, (raw, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return raw
      try {
        return String.fromCodePoint(cp)
      } catch {
        return raw
      }
    })
    .replace(/&#(\d+);?/g, (raw, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return raw
      try {
        return String.fromCodePoint(cp)
      } catch {
        return raw
      }
    })
    .replace(/&([a-zA-Z]+);?/g, (raw, name: string) => {
      const mapped = NAMED_HTML_ENTITIES[name.toLowerCase()]
      return mapped !== undefined ? mapped : raw
    })
}

function isExternalHttpUrl(rawUrl: string, unescapeMarkdownPunctuation: boolean): boolean {
  let s = rawUrl.trim()
  if (s.startsWith('<') && s.endsWith('>') && s.length >= 2) {
    s = s.slice(1, -1).trim()
  }
  if (unescapeMarkdownPunctuation) {
    s = s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1')
  }
  s = decodeHtmlEntitiesForUrlCheck(s)
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0020]+/g, '')
  return /^(?:https?:)?\/\//i.test(s)
}

function normalizeRefId(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

function parseBlockquotePrefix(line: string): { bqDepth: number; rest: string } {
  let rest = line
  let bqDepth = 0
  while (true) {
    const m = /^[ \t]{0,3}>[ \t]?/.exec(rest)
    if (!m) break
    bqDepth += 1
    rest = rest.slice(m[0].length)
  }
  return { bqDepth, rest }
}

function replaceOutsideInlineCode(line: string, transform: (segment: string) => string): string {
  let out = ''
  let i = 0
  let segStart = 0
  const len = line.length
  while (i < len) {
    if (line[i] !== '`') {
      i += 1
      continue
    }
    let tickEnd = i
    while (tickEnd < len && line[tickEnd] === '`') tickEnd += 1
    const tickCount = tickEnd - i

    // Search forward for a matching exact backtick run on the same line
    let search = tickEnd
    let closeStart = -1
    while (search < len) {
      if (line[search] !== '`') {
        search += 1
        continue
      }
      let runEnd = search
      while (runEnd < len && line[runEnd] === '`') runEnd += 1
      if (runEnd - search === tickCount) {
        closeStart = search
        break
      }
      search = runEnd
    }

    if (closeStart >= 0) {
      if (i > segStart) out += transform(line.slice(segStart, i))
      out += line.slice(i, closeStart + tickCount)
      i = closeStart + tickCount
      segStart = i
    } else {
      // Unclosed backtick run is literal text, not a code span
      i = tickEnd
    }
  }
  if (segStart < len) out += transform(line.slice(segStart))
  return out
}

function hasExternalUrlInSrcset(srcset: string): boolean {
  const parts = srcset.split(',')
  for (const part of parts) {
    const candidate = part.trim().split(/\s+/)[0] ?? ''
    if (candidate && isExternalHttpUrl(candidate, false)) return true
  }
  return false
}

function replaceBlockedImagesInSegment(
  segment: string,
  blockedRefIds: ReadonlySet<string>
): string {
  let next = segment
  // Inline Markdown images supporting 1-level balanced parentheses in destination URLs
  next = next.replace(
    /!\[((?:\\.|[^\]\\])*)\]\([ \t]*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\([^)\n]*\)))?[ \t]*\)/g,
    (match, alt: string, angleUrl?: string, bareUrl?: string) => {
      const url = angleUrl ?? bareUrl ?? ''
      if (!isExternalHttpUrl(url, true)) return match
      const label = typeof alt === 'string' && alt.trim() ? `: ${alt.trim()}` : ''
      return `[已屏蔽外部图片${label}]`
    }
  )

  if (blockedRefIds.size > 0) {
    // Full and collapsed reference images: ![alt][ref] / ![alt][]
    next = next.replace(
      /!\[((?:\\.|[^\]\\])*)\]\[([^\]]*)\]/g,
      (match, alt: string, refId: string) => {
        const key = normalizeRefId(refId || alt || '')
        if (!blockedRefIds.has(key)) return match
        const label = typeof alt === 'string' && alt.trim() ? `: ${alt.trim()}` : ''
        return `[已屏蔽外部图片${label}]`
      }
    )
    // Shortcut reference images: ![alt]
    next = next.replace(
      /!\[((?:\\.|[^\]\\])*)\](?!\s*[\[(])/g,
      (match, alt: string) => {
        const key = normalizeRefId(alt || '')
        if (!blockedRefIds.has(key)) return match
        const label = typeof alt === 'string' && alt.trim() ? `: ${alt.trim()}` : ''
        return `[已屏蔽外部图片${label}]`
      }
    )
  }

  // HTML <img> tags with external http(s) src or srcset (entity-aware)
  next = next.replace(/<img\b[^>]*\/?>/gi, (tag) => {
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i.exec(tag)
    if (srcMatch) {
      const srcVal = srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? ''
      if (isExternalHttpUrl(srcVal, false)) return '[已屏蔽外部图片]'
    }
    const srcsetMatch = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/i.exec(tag)
    if (srcsetMatch) {
      const srcsetVal = srcsetMatch[1] ?? srcsetMatch[2] ?? srcsetMatch[3] ?? ''
      if (hasExternalUrlInSrcset(srcsetVal)) return '[已屏蔽外部图片]'
    }
    return tag
  })

  return next
}

function collectUsedImageRefIds(lines: readonly string[]): Set<string> {
  const used = new Set<string>()
  let inFence = false
  let fenceChar: '`' | '~' = '`'
  let fenceCount = 0
  let fenceBqDepth = 0

  for (const line of lines) {
    const { bqDepth, rest } = parseBlockquotePrefix(line)
    if (inFence) {
      if (bqDepth < fenceBqDepth) {
        inFence = false
      } else {
        const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceCount},}[ \\t]*$`)
        if (closeRe.test(rest)) inFence = false
        continue
      }
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rest)
    if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
      inFence = true
      fenceChar = openMatch[1][0] as '`' | '~'
      fenceCount = openMatch[1].length
      fenceBqDepth = bqDepth
      continue
    }
    replaceOutsideInlineCode(rest, (segment) => {
      const fullRe = /!\[((?:\\.|[^\]\\])*)\]\[([^\]]*)\]/g
      let m: RegExpExecArray | null
      while ((m = fullRe.exec(segment)) !== null) {
        used.add(normalizeRefId(m[2] || m[1] || ''))
      }
      const shortRe = /!\[((?:\\.|[^\]\\])*)\](?!\s*[\[(])/g
      while ((m = shortRe.exec(segment)) !== null) {
        used.add(normalizeRefId(m[1] || ''))
      }
      return segment
    })
  }
  return used
}

/**
 * 剥离 Markdown 中指向外部 http(s):// 的内联/引用式/HTML 图片，防止 untrusted-trigger 像素追踪或数据外泄。
 * 保留 fenced code block（含引用块内围栏）与成对 inline code span 内的原文不变。
 */
export function stripExternalHttpImagesFromMarkdown(markdown: string): string {
  if (!markdown) return ''
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blockedRefIds = new Set<string>()
  const blockedDefLineIndices = new Set<number>()

  // Pass 1: collect reference-style definitions whose URL resolves to http(s):// or //
  let inFence = false
  let fenceChar: '`' | '~' = '`'
  let fenceCount = 0
  let fenceBqDepth = 0
  for (let i = 0; i < lines.length; i += 1) {
    const { bqDepth, rest } = parseBlockquotePrefix(lines[i])
    if (inFence) {
      if (bqDepth < fenceBqDepth) {
        inFence = false
      } else {
        const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceCount},}[ \\t]*$`)
        if (closeRe.test(rest)) inFence = false
        continue
      }
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rest)
    if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
      inFence = true
      fenceChar = openMatch[1][0] as '`' | '~'
      fenceCount = openMatch[1].length
      fenceBqDepth = bqDepth
      continue
    }
    const defMatch = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))/.exec(rest)
    if (defMatch) {
      const url = (defMatch[2] ?? defMatch[3] ?? '').trim()
      if (isExternalHttpUrl(url, true)) {
        blockedRefIds.add(normalizeRefId(defMatch[1]))
        blockedDefLineIndices.add(i)
      }
      continue
    }
    const emptyDefMatch = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*$/.exec(rest)
    if (emptyDefMatch && i + 1 < lines.length) {
      const nextParsed = parseBlockquotePrefix(lines[i + 1])
      if (nextParsed.bqDepth === bqDepth) {
        const nextUrlMatch = /^[ \t]*(?:<([^>\n]+)>|(\S+))/.exec(nextParsed.rest)
        if (nextUrlMatch) {
          const url = (nextUrlMatch[1] ?? nextUrlMatch[2] ?? '').trim()
          if (isExternalHttpUrl(url, true)) {
            blockedRefIds.add(normalizeRefId(emptyDefMatch[1]))
            blockedDefLineIndices.add(i)
            blockedDefLineIndices.add(i + 1)
          }
        }
      }
    }
  }

  const usedImageRefIds =
    blockedRefIds.size > 0 ? collectUsedImageRefIds(lines) : new Set<string>()

  // Pass 2: replace external images outside fences and inline code spans
  inFence = false
  fenceBqDepth = 0
  const outLines = lines.map((line, lineIdx) => {
    const { bqDepth, rest } = parseBlockquotePrefix(line)
    if (inFence) {
      if (bqDepth < fenceBqDepth) {
        inFence = false
      } else {
        const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceCount},}[ \\t]*$`)
        if (closeRe.test(rest)) inFence = false
        return line
      }
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rest)
    if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
      inFence = true
      fenceChar = openMatch[1][0] as '`' | '~'
      fenceCount = openMatch[1].length
      fenceBqDepth = bqDepth
      return line
    }
    if (blockedDefLineIndices.has(lineIdx)) {
      const defMatch = /^[ \t]{0,3}\[([^\]]+)\]:/.exec(rest)
      if (defMatch) {
        const defId = normalizeRefId(defMatch[1])
        if (blockedRefIds.has(defId) && usedImageRefIds.has(defId)) return ''
      } else if (lineIdx > 0 && blockedDefLineIndices.has(lineIdx - 1)) {
        const prevRest = parseBlockquotePrefix(lines[lineIdx - 1]).rest
        const prevDefMatch = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*$/.exec(prevRest)
        if (prevDefMatch) {
          const defId = normalizeRefId(prevDefMatch[1])
          if (blockedRefIds.has(defId) && usedImageRefIds.has(defId)) return ''
        }
      }
    }
    const prefix = line.slice(0, line.length - rest.length)
    return `${prefix}${replaceOutsideInlineCode(rest, (seg) =>
      replaceBlockedImagesInSegment(seg, blockedRefIds)
    )}`
  })

  return outLines.join('\n')
}

export const CHAT_PANE_FILE_LINK_PREFIX = 'sa-pane-file:'

export interface ChatFileLinkTarget {
  filePath: string
  baseFilePath?: string
  startLine?: number
  endLine?: number
}

const RECOGNIZED_FILE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'jsonc',
  'md',
  'mdx',
  'markdown',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'xml',
  'yml',
  'yaml',
  'toml',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'rb',
  'php',
  'sql',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'txt',
  'log',
  'ini',
  'conf',
  'env',
  'vue',
  'svelte',
  'gradle',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
])

const RECOGNIZED_ROOT_FILENAMES = new Set([
  'readme.md',
  'changelog.md',
  'license',
  'package.json',
  'tsconfig.json',
  'cargo.toml',
  'dockerfile',
  'makefile',
])

function extractLineRangeSuffix(raw: string): { path: string; startLine?: number; endLine?: number } {
  const hashMatch = /^(.*)#L(\d+)(?:-L?(\d+))?$/i.exec(raw)
  if (hashMatch && hashMatch[1]) {
    const startLine = Number.parseInt(hashMatch[2], 10)
    const endRaw = hashMatch[3] ? Number.parseInt(hashMatch[3], 10) : undefined
    if (Number.isFinite(startLine) && startLine > 0) {
      return {
        path: hashMatch[1],
        startLine,
        ...(endRaw && endRaw >= startLine ? { endLine: endRaw } : {}),
      }
    }
  }
  const colonColMatch = /^(.*):(\d+):(\d+)(?:-(\d+)(?::\d+)?)?$/.exec(raw)
  if (colonColMatch && colonColMatch[1] && !/^[a-zA-Z]$/.test(colonColMatch[1])) {
    const startLine = Number.parseInt(colonColMatch[2], 10)
    const endRaw = colonColMatch[4] ? Number.parseInt(colonColMatch[4], 10) : undefined
    if (Number.isFinite(startLine) && startLine > 0) {
      return {
        path: colonColMatch[1],
        startLine,
        ...(endRaw && endRaw >= startLine ? { endLine: endRaw } : {}),
      }
    }
  }
  const colonMatch = /^(.*):(\d+)(?:-(\d+))?$/.exec(raw)
  if (colonMatch && colonMatch[1] && !/^[a-zA-Z]$/.test(colonMatch[1])) {
    const startLine = Number.parseInt(colonMatch[2], 10)
    const endRaw = colonMatch[3] ? Number.parseInt(colonMatch[3], 10) : undefined
    if (Number.isFinite(startLine) && startLine > 0) {
      return {
        path: colonMatch[1],
        startLine,
        ...(endRaw && endRaw >= startLine ? { endLine: endRaw } : {}),
      }
    }
  }
  return { path: raw }
}

function getLowerExtension(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

function safeDecodeUriComponent(input: string): string {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}

export function parseChatFileLinkTarget(rawUrl: string): ChatFileLinkTarget | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null
  if (/^(?:https?|mailto|javascript|data|vbscript|tel):/i.test(trimmed)) return null

  if (/^file:\/\//i.test(trimmed)) {
    const withoutScheme = trimmed.slice('file://'.length)
    const hashIdx = withoutScheme.indexOf('#')
    const rawPathPart = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme
    const rawFrag = hashIdx >= 0 ? withoutScheme.slice(hashIdx) : ''
    let decodedPath = safeDecodeUriComponent(rawPathPart)
    if (/^\/[a-zA-Z]:[\\/]/.test(decodedPath)) {
      decodedPath = decodedPath.slice(1)
    }
    if (!decodedPath || decodedPath.includes('\0')) return null
    const parsed = extractLineRangeSuffix(`${decodedPath}${rawFrag}`)
    const cleanPath = parsed.path.trim()
    if (!cleanPath) return null
    return {
      filePath: cleanPath,
      ...(parsed.startLine ? { startLine: parsed.startLine } : {}),
      ...(parsed.endLine ? { endLine: parsed.endLine } : {}),
    }
  }

  // Reject any other explicit URI scheme (keep Windows drive letters like E:\... and file:line[:col] refs)
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) &&
    !/^[a-zA-Z]:[\\/]/.test(trimmed) &&
    !/^[^:/\\]+:\d+(?::\d+(?:-\d+(?::\d+)?)?|-\d+)?$/.test(trimmed)
  ) {
    return null
  }

  const parsed = extractLineRangeSuffix(safeDecodeUriComponent(trimmed))
  const cleanPath = parsed.path.trim()
  if (!cleanPath || cleanPath.includes('\0')) return null
  if (/[?#]/.test(cleanPath)) return null
  const hasSep = /[\\/]/.test(cleanPath)
  const ext = getLowerExtension(cleanPath)
  const baseLower = (cleanPath.split(/[\\/]/).pop() ?? '').toLowerCase()
  if (!hasSep && !RECOGNIZED_ROOT_FILENAMES.has(baseLower) && !RECOGNIZED_FILE_EXTENSIONS.has(ext)) {
    return null
  }
  return {
    filePath: cleanPath,
    ...(parsed.startLine ? { startLine: parsed.startLine } : {}),
    ...(parsed.endLine ? { endLine: parsed.endLine } : {}),
  }
}

export function parseInlineCodeFileTarget(rawText: string): ChatFileLinkTarget | null {
  if (typeof rawText !== 'string') return null
  const trimmed = rawText.trim()
  if (trimmed.length < 3 || trimmed.length > 300) return null
  if (/\s/.test(trimmed) || trimmed.startsWith('-')) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null
  if (/^(?:https?|file|mailto|javascript|data):/i.test(trimmed)) return null

  const parsed = extractLineRangeSuffix(trimmed)
  const cleanPath = parsed.path.trim()
  if (!cleanPath || cleanPath.endsWith('/') || cleanPath.endsWith('\\')) return null
  const hasSep = /[\\/]/.test(cleanPath)
  const baseLower = (cleanPath.split(/[\\/]/).pop() ?? '').toLowerCase()
  const ext = getLowerExtension(cleanPath)
  const hasRecognizedExt = RECOGNIZED_FILE_EXTENSIONS.has(ext)
  const hasLineSuffix = parsed.startLine !== undefined

  if (
    (hasSep && hasRecognizedExt) ||
    RECOGNIZED_ROOT_FILENAMES.has(baseLower) ||
    (hasLineSuffix && hasRecognizedExt)
  ) {
    return {
      filePath: cleanPath,
      ...(parsed.startLine ? { startLine: parsed.startLine } : {}),
      ...(parsed.endLine ? { endLine: parsed.endLine } : {}),
    }
  }
  return null
}

export function buildDeterministicFilePaneId(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').trim().toLowerCase()
  let h = 2166136261
  for (let i = 0; i < normalized.length; i += 1) {
    h ^= normalized.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  const hex = (h >>> 0).toString(16).padStart(8, '0')
  const base = (normalized.split('/').pop() ?? 'file').replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  const maxSlug = 64 - 'file-'.length - 9
  const slug = (base || 'file').slice(0, maxSlug)
  const id = `file-${hex}-${slug}`
  return isValidPaneId(id) ? id : `file-${hex}`
}

export type ChatTextFileRefSegment =
  | { type: 'text'; text: string }
  | { type: 'file'; text: string; target: ChatFileLinkTarget }

const TEXT_FILE_REF_BODY_CHAR_RE = /^[^\s<>'"`()[\]{}，。、；：！？（）【】《》“”‘’「」『』|*?]/
const TEXT_FILE_REF_PREFIX_RE = /(?:[a-zA-Z]:[\\/]|\.{1,2}[\\/]|\/|[a-zA-Z0-9._-]+[\\/])/y
const TEXT_FILE_REF_PREV_REJECT_RE = /[a-zA-Z0-9_.@:/\\]/
const TEXT_FILE_REF_NEXT_REJECT_RE = /[a-zA-Z0-9_./\\-]/
const TEXT_FILE_REF_EXT_END_RE =
  /\.([a-zA-Z0-9]+)(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+(?:-\d+(?::\d+)?)?|-\d+)?)?/gi
const TEXT_FILE_REF_DOMAIN_RE = /^(?:www\.|.*\.(?:com|org|net|io|dev|cn|gov|edu|app|ai|gg|me|co))$/i
const TEXT_FILE_REF_ROOT_NAME_RE =
  /(?:README\.md|CHANGELOG\.md|package\.json|tsconfig\.json|Cargo\.toml|Dockerfile|Makefile)(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+(?:-\d+(?::\d+)?)?|-\d+)?)?/iy
const TEXT_FILE_REF_ROOT_PREV_REJECT_RE = /[a-zA-Z0-9_.@:/\\-]/

function isAsciiPathStartAllowed(text: string, idx: number): boolean {
  if (idx <= 0) return true
  return !TEXT_FILE_REF_PREV_REJECT_RE.test(text[idx - 1])
}

function matchBranchAFileRef(text: string, start: number): { raw: string; end: number } | null {
  if (!isAsciiPathStartAllowed(text, start)) return null
  TEXT_FILE_REF_PREFIX_RE.lastIndex = start
  const prefixMatch = TEXT_FILE_REF_PREFIX_RE.exec(text)
  if (!prefixMatch) return null
  const prefix = prefixMatch[0]
  if (prefix === '/' && text[start + 1] === '/') return null

  // Reject schemeless web domains like example.com/index.html or www.foo.org/a.md
  if (
    !/^[a-zA-Z]:[\\/]/.test(prefix) &&
    !prefix.startsWith('./') &&
    !prefix.startsWith('../') &&
    !prefix.startsWith('.\\') &&
    !prefix.startsWith('..\\') &&
    !prefix.startsWith('/')
  ) {
    const firstSeg = prefix.slice(0, -1)
    if (TEXT_FILE_REF_DOMAIN_RE.test(firstSeg)) return null
  }

  let runEnd = TEXT_FILE_REF_PREFIX_RE.lastIndex
  while (runEnd < text.length && TEXT_FILE_REF_BODY_CHAR_RE.test(text[runEnd])) {
    runEnd += 1
  }
  const token = text.slice(start, runEnd)
  if (token.startsWith('//') || token.includes('://')) return null

  const searchFrom = prefix.length
  TEXT_FILE_REF_EXT_END_RE.lastIndex = searchFrom
  let extMatch: RegExpExecArray | null
  while ((extMatch = TEXT_FILE_REF_EXT_END_RE.exec(token)) !== null) {
    const ext = extMatch[1].toLowerCase()
    if (!RECOGNIZED_FILE_EXTENSIONS.has(ext)) continue
    const endOffset = extMatch.index + extMatch[0].length
    const absEnd = start + endOffset
    const nextChar = absEnd < text.length ? text[absEnd] : ''
    if (nextChar && TEXT_FILE_REF_NEXT_REJECT_RE.test(nextChar)) continue
    if (nextChar === '#' && /^#L\d/i.test(text.slice(absEnd))) continue
    if (nextChar === ':' && /^:\d/.test(text.slice(absEnd))) continue
    const candidate = token.slice(0, endOffset)
    if (candidate.startsWith('//') || candidate.includes('://')) return null
    if (parseChatFileLinkTarget(candidate)) {
      return { raw: candidate, end: absEnd }
    }
  }
  return null
}

function matchBranchBRootFileRef(text: string, start: number): { raw: string; end: number } | null {
  if (start > 0 && TEXT_FILE_REF_ROOT_PREV_REJECT_RE.test(text[start - 1])) return null
  TEXT_FILE_REF_ROOT_NAME_RE.lastIndex = start
  const match = TEXT_FILE_REF_ROOT_NAME_RE.exec(text)
  if (!match) return null
  const end = start + match[0].length
  const nextChar = end < text.length ? text[end] : ''
  if (nextChar && TEXT_FILE_REF_NEXT_REJECT_RE.test(nextChar)) return null
  const candidate = match[0]
  if (parseChatFileLinkTarget(candidate)) {
    return { raw: candidate, end }
  }
  return null
}

const TEXT_FILE_REF_FAST_ROOT_RE = /dockerfile|makefile/i
const TEXT_FILE_REF_ROOT_SCAN_RE =
  /(?:README\.md|CHANGELOG\.md|package\.json|tsconfig\.json|Cargo\.toml|Dockerfile|Makefile)/gi
const TEXT_FILE_REF_CANDIDATE_SCAN_RE =
  /(?:[a-zA-Z]:[\\/]|\.{1,2}[\\/]|\/|[a-zA-Z0-9._-]+[\\/]|(?:README\.md|CHANGELOG\.md|package\.json|tsconfig\.json|Cargo\.toml|Dockerfile|Makefile))/gi

export function splitTextWithFileRefs(text: string): ChatTextFileRefSegment[] {
  if (!text) return []
  if (!text.includes('.') && !TEXT_FILE_REF_FAST_ROOT_RE.test(text)) {
    return [{ type: 'text', text }]
  }

  const hasSep = text.includes('/') || text.includes('\\')
  const re = hasSep ? TEXT_FILE_REF_CANDIDATE_SCAN_RE : TEXT_FILE_REF_ROOT_SCAN_RE
  re.lastIndex = 0

  const segments: ChatTextFileRefSegment[] = []
  let plainStart = 0
  let match: RegExpExecArray | null

  while ((match = re.exec(text)) !== null) {
    const idx = match.index
    const hit = hasSep
      ? (matchBranchAFileRef(text, idx) ?? matchBranchBRootFileRef(text, idx))
      : matchBranchBRootFileRef(text, idx)
    if (!hit) continue
    const target = parseChatFileLinkTarget(hit.raw)
    if (!target) continue
    if (idx > plainStart) {
      segments.push({ type: 'text', text: text.slice(plainStart, idx) })
    }
    segments.push({ type: 'file', text: hit.raw, target })
    plainStart = hit.end
    re.lastIndex = hit.end
  }

  if (segments.length === 0) {
    return [{ type: 'text', text }]
  }
  if (plainStart < text.length) {
    segments.push({ type: 'text', text: text.slice(plainStart) })
  }
  return segments
}

export interface ParsedMarkdownFrontmatter {
  fields: Array<{ key: string; value: string }>
  body: string
  frontmatterLineCount: number
}

export function parseMarkdownFrontmatter(markdown: string): ParsedMarkdownFrontmatter | null {
  if (!markdown) return null
  const normalized = markdown.replace(/\r\n?/g, '\n')
  if (!normalized.startsWith('---\n')) return null
  const lines = normalized.split('\n')
  const maxScan = Math.min(lines.length, 42)
  let closeIdx = -1
  for (let i = 1; i < maxScan; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed === '---' || trimmed === '...') {
      closeIdx = i
      break
    }
  }
  if (closeIdx < 1) return null
  const fields: Array<{ key: string; value: string }> = []
  for (let i = 1; i < closeIdx; i += 1) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^([A-Za-z0-9_.\-\u4e00-\u9fa5]+)\s*:\s*(.*)$/.exec(raw)
    if (!match) continue
    const key = match[1].trim()
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    fields.push({ key, value })
  }
  if (fields.length === 0) return null
  return {
    fields,
    body: lines.slice(closeIdx + 1).join('\n'),
    frontmatterLineCount: closeIdx + 1,
  }
}

export function stripInlineMarkdownFormatting(text: string): string {
  if (!text) return ''
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .trim()
}

export interface MarkdownOutlineHeading {
  index: number
  level: 1 | 2 | 3 | 4 | 5 | 6
  text: string
  line: number
}

function stripRealHtmlCommentsOutsideCodeSpans(line: string): {
  sanitized: string
  openedUnclosedComment: boolean
} {
  let out = ''
  let i = 0
  const unclosedTickLens = new Set<number>()
  while (i < line.length) {
    const ch = line[i]
    if (ch === '\\' && i + 1 < line.length) {
      out += line.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === '`') {
      let tickEnd = i
      while (tickEnd < line.length && line[tickEnd] === '`') tickEnd += 1
      const tickLen = tickEnd - i
      if (!unclosedTickLens.has(tickLen)) {
        let j = tickEnd
        let closeStart = -1
        while (j < line.length) {
          if (line[j] === '`') {
            let runEnd = j
            while (runEnd < line.length && line[runEnd] === '`') runEnd += 1
            if (runEnd - j === tickLen) {
              closeStart = j
              break
            }
            j = runEnd
          } else {
            j += 1
          }
        }
        if (closeStart >= 0) {
          out += line.slice(i, closeStart + tickLen)
          i = closeStart + tickLen
          continue
        }
        unclosedTickLens.add(tickLen)
      }
      out += line.slice(i, tickEnd)
      i = tickEnd
      continue
    }
    if (line.startsWith('<!--', i)) {
      const closeIdx = line.indexOf('-->', i + 4)
      if (closeIdx < 0) {
        return { sanitized: out, openedUnclosedComment: true }
      }
      i = closeIdx + 3
      continue
    }
    out += ch
    i += 1
  }
  return { sanitized: out, openedUnclosedComment: false }
}

export function extractMarkdownOutline(markdown: string): MarkdownOutlineHeading[] {
  if (!markdown) return []
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const fm = parseMarkdownFrontmatter(normalized)
  const startIdx = fm ? fm.frontmatterLineCount : 0
  const headings: MarkdownOutlineHeading[] = []
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let inHtmlComment = false
  let prevSetextCandidate: { prefix: string; text: string; line: number } | null = null

  const splitBlockquotePrefix = (line: string): { prefix: string; body: string } => {
    const m = /^((?:[ \t]{0,3}>[ \t]?)*)(.*)$/.exec(line)
    return { prefix: m?.[1] ?? '', body: m?.[2] ?? line }
  }
  const normalizeBqLevel = (prefix: string): string => prefix.replace(/[^>]/g, '')
  const isSetextCandidateBody = (body: string): boolean => {
    const trimmed = body.trim()
    if (!trimmed) return false
    if (/^#{1,6}(?:[ \t]|$)/.test(trimmed)) return false
    if (/^(?:[-*+][ \t]|\d+[.)][ \t])/.test(trimmed)) return false
    if (/^\|/.test(trimmed)) return false
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) return false
    if (/^(?:[-*_][ \t]*){3,}$/.test(trimmed)) return false
    if (/^<!--/.test(trimmed)) return false
    return true
  }

  for (let i = startIdx; i < lines.length; i += 1) {
    const rawLine = lines[i]
    const { prefix, body } = splitBlockquotePrefix(rawLine)
    const bqLevel = normalizeBqLevel(prefix)

    if (fenceChar !== null) {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(body)) fenceChar = null
      prevSetextCandidate = null
      continue
    }

    let workingBody = body
    let closedCommentOnLine = false
    if (inHtmlComment) {
      const endIdx = body.indexOf('-->')
      if (endIdx < 0) {
        prevSetextCandidate = null
        continue
      }
      inHtmlComment = false
      prevSetextCandidate = null
      closedCommentOnLine = true
      workingBody = body.slice(endIdx + 3).trimStart()
      if (!workingBody) continue
    }

    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(workingBody)
    if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
      fenceChar = openMatch[1][0] as '`' | '~'
      fenceLen = openMatch[1].length
      prevSetextCandidate = null
      continue
    }

    const { sanitized: sanitizedBody, openedUnclosedComment } =
      stripRealHtmlCommentsOutsideCodeSpans(workingBody)
    if (openedUnclosedComment) {
      inHtmlComment = true
    }
    if (!sanitizedBody.trim()) {
      prevSetextCandidate = null
      continue
    }

    const setextMatch = /^[ \t]{0,3}(=+|-+)[ \t]*$/.exec(sanitizedBody)
    if (
      setextMatch &&
      prevSetextCandidate &&
      prevSetextCandidate.prefix === bqLevel &&
      prevSetextCandidate.line === i
    ) {
      const level = setextMatch[1][0] === '=' ? 1 : 2
      const cleaned = stripInlineMarkdownFormatting(prevSetextCandidate.text)
      headings.push({
        index: headings.length,
        level: level as 1 | 2,
        text: cleaned || prevSetextCandidate.text,
        line: prevSetextCandidate.line,
      })
      prevSetextCandidate = null
      continue
    }

    const hMatch = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(sanitizedBody)
    if (hMatch) {
      const cleaned = stripInlineMarkdownFormatting(hMatch[2].trim())
      headings.push({
        index: headings.length,
        level: hMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6,
        text: cleaned || hMatch[2].trim(),
        line: i + 1,
      })
      prevSetextCandidate = null
      continue
    }

    if (!openedUnclosedComment && !closedCommentOnLine && isSetextCandidateBody(sanitizedBody)) {
      prevSetextCandidate = { prefix: bqLevel, text: sanitizedBody.trim(), line: i + 1 }
    } else {
      prevSetextCandidate = null
    }
  }
  return headings
}

export function resolveRelativeWorkspacePath(baseFilePath: string, targetPath: string): string {
  const normBase = baseFilePath.replace(/\\/g, '/').trim()
  const normTarget = targetPath.replace(/\\/g, '/').trim()
  if (!normTarget) return ''
  if (normTarget.startsWith('/') || /^[a-zA-Z]:\//.test(normTarget)) {
    return normTarget
  }

  let rootPrefix = ''
  let baseRest = normBase
  const driveMatch = /^([a-zA-Z]:)\/(.*)$/.exec(normBase)
  if (driveMatch) {
    rootPrefix = `${driveMatch[1]}/`
    baseRest = driveMatch[2]
  } else if (normBase.startsWith('/')) {
    rootPrefix = '/'
    baseRest = normBase.slice(1)
  }

  const lastSlash = baseRest.lastIndexOf('/')
  const baseDir = lastSlash >= 0 ? baseRest.slice(0, lastSlash) : ''
  const combined = baseDir ? `${baseDir}/${normTarget}` : normTarget
  const parts = combined.split('/')
  const resolved: string[] = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') {
        resolved.pop()
      } else if (!rootPrefix) {
        resolved.push('..')
      }
      continue
    }
    resolved.push(seg)
  }
  return `${rootPrefix}${resolved.join('/')}`
}
