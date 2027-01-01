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
