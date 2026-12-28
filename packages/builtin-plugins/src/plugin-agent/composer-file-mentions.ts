import type { AgentFileSuggestionEntry } from '@superagent/shared'

/**
 * Pure file-mention parsing, formatting, insertion, removal, and path highlighting helpers
 * inspired by Paseo's `@"path"` prompt grammar.
 *
 * NOTE: Keep this module free of `node:*` imports and DOM globals so it compiles under both
 * `tsconfig.node.json` and `tsconfig.web.json` (ES2022).
 */

export interface FileMentionRange {
  start: number
  end: number
  query: string
}

export interface ParsedFileMentionToken {
  start: number
  end: number
  raw: string
  path: string
  basename: string
}

export interface HighlightSegment {
  start: number
  text: string
  marked: boolean
}

const WORD_BEFORE_MENTION = /[\w+]/
const INVALID_MENTION_QUERY_CHARS = /[\s\n\r\t"'<>]/
const FILE_MENTION_RE = /(?<![\w+])@"((?:\\.|[^"\\\n])+)"/g
const SAME_LINE_SPACE_RE = /^[^\S\r\n]/
const TRAILING_WS_RE = /\s$/
const ESCAPE_CHAR_RE = /[\\"]/g
const UNESCAPE_CHAR_RE = /\\(.)/g
const PATH_SEPARATOR_RE = /\/+/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\/$/
const WINDOWS_ABS_RE = /^[a-zA-Z]:\//

/**
 * Whether an `@` at `index` of `text` can start a file mention (rejects email addresses like
 * `alice@example.com` or `noreply+@example.com`).
 */
export function canStartFileMention(text: string, index: number): boolean {
  return index === 0 || !WORD_BEFORE_MENTION.test(text[index - 1] ?? '')
}

/**
 * Finds the active `@query` mention ending at `cursorIndex`, or `null` when the caret is not
 * inside an open file mention token.
 */
export function findActiveFileMention(
  text: string,
  cursorIndex: number = text.length
): FileMentionRange | null {
  const clampedCursor = Math.max(0, Math.min(text.length, cursorIndex))
  const beforeCursor = text.slice(0, clampedCursor)

  for (
    let atIndex = beforeCursor.lastIndexOf('@');
    atIndex >= 0;
    atIndex = atIndex === 0 ? -1 : beforeCursor.lastIndexOf('@', atIndex - 1)
  ) {
    if (!canStartFileMention(beforeCursor, atIndex)) {
      continue
    }
    const query = beforeCursor.slice(atIndex + 1)
    if (INVALID_MENTION_QUERY_CHARS.test(query)) {
      continue
    }
    return {
      start: atIndex,
      end: clampedCursor,
      query,
    }
  }

  return null
}

/** Formats a file or directory path into Paseo's canonical `@"path"` token. */
export function formatFileMention(filePath: string): string {
  return `@"${filePath.replace(ESCAPE_CHAR_RE, '\\$&')}"`
}

function unescapeMentionPath(quoted: string): string {
  return quoted.replace(UNESCAPE_CHAR_RE, '$1')
}

function getMentionBasename(mentionPath: string): string {
  const segments = mentionPath.split(PATH_SEPARATOR_RE).filter((seg) => seg.length > 0)
  return segments.length > 0 ? segments[segments.length - 1] : mentionPath
}

/**
 * Replaces `range` with `@"entryPath"` plus a single trailing space (preserving any existing
 * same-line space/tab after `range`).
 */
export function applyFileMentionSelection(
  text: string,
  range: FileMentionRange,
  entryPath: string
): { text: string; cursorPos: number } {
  const token = formatFileMention(entryPath)
  const before = text.slice(0, range.start)
  const after = text.slice(range.end)
  const space = SAME_LINE_SPACE_RE.test(after) ? '' : ' '
  const cursorPos = before.length + token.length + 1
  return {
    text: `${before}${token}${space}${after}`,
    cursorPos,
  }
}

/** Inserts an `@` trigger at `cursorPos`, adding a leading space when attached to a word char. */
export function insertAtTrigger(
  text: string,
  cursorPos: number = text.length
): { text: string; cursorPos: number } {
  const clamped = Math.max(0, Math.min(text.length, cursorPos))
  const before = text.slice(0, clamped)
  const after = text.slice(clamped)
  const needsLeadingSpace =
    before.length > 0 && WORD_BEFORE_MENTION.test(before[before.length - 1] ?? '')
  const inserted = needsLeadingSpace ? ' @' : '@'
  return {
    text: `${before}${inserted}${after}`,
    cursorPos: before.length + inserted.length,
  }
}

function normalizePosixSlashes(rawPath: string): string {
  const slashed = rawPath.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  if (slashed === '/' || WINDOWS_DRIVE_ROOT_RE.test(slashed)) {
    return slashed
  }
  return slashed.replace(/\/+$/, '')
}

/**
 * Normalizes a picked path into POSIX slashes and makes it relative when it lies strictly inside
 * `workspaceRoot`.
 */
export function toMentionPath(pickedPath: string, workspaceRoot?: string | null): string {
  const normPicked = normalizePosixSlashes(pickedPath.trim())
  if (!normPicked) return ''

  const rawRoot = workspaceRoot?.trim()
  if (!rawRoot) return normPicked

  const normRoot = normalizePosixSlashes(rawRoot)
  if (!normRoot) return normPicked

  const compareCaseInsensitive = WINDOWS_ABS_RE.test(normPicked) || WINDOWS_ABS_RE.test(normRoot)
  const cmpPicked = compareCaseInsensitive ? normPicked.toLowerCase() : normPicked
  const cmpRoot = compareCaseInsensitive ? normRoot.toLowerCase() : normRoot
  const rootPrefix = cmpRoot.endsWith('/') ? cmpRoot : `${cmpRoot}/`

  if (cmpPicked.startsWith(rootPrefix)) {
    const rel = normPicked.slice(rootPrefix.length)
    return rel || normPicked
  }
  return normPicked
}

/**
 * Inserts one or more picked file paths as `@"path"` tokens, replacing `activeRange` when open
 * or inserting at `cursorPos` otherwise.
 */
export function insertMultipleFileMentions(
  text: string,
  activeRange: FileMentionRange | null,
  cursorPos: number,
  entryPaths: readonly string[]
): { text: string; cursorPos: number } {
  const cleanPaths = entryPaths.map((p) => p.trim()).filter((p) => p.length > 0)
  const clamped = Math.max(0, Math.min(text.length, cursorPos))
  if (cleanPaths.length === 0) {
    return { text, cursorPos: clamped }
  }

  const joined = cleanPaths.map((p) => formatFileMention(p)).join(' ')
  if (activeRange) {
    const before = text.slice(0, activeRange.start)
    const after = text.slice(activeRange.end)
    const trailingSpace = SAME_LINE_SPACE_RE.test(after) ? '' : ' '
    return {
      text: `${before}${joined}${trailingSpace}${after}`,
      cursorPos: before.length + joined.length + 1,
    }
  }

  const before = text.slice(0, clamped)
  const after = text.slice(clamped)
  const leadingSpace = before.length > 0 && !TRAILING_WS_RE.test(before) ? ' ' : ''
  const trailingSpace = SAME_LINE_SPACE_RE.test(after) ? '' : ' '
  return {
    text: `${before}${leadingSpace}${joined}${trailingSpace}${after}`,
    cursorPos: before.length + leadingSpace.length + joined.length + 1,
  }
}

/** Parses all completed `@"path"` tokens from a prompt string. */
export function extractFileMentionTokens(text: string): ParsedFileMentionToken[] {
  const out: ParsedFileMentionToken[] = []
  FILE_MENTION_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = FILE_MENTION_RE.exec(text)) !== null) {
    const raw = match[0]
    const unescaped = unescapeMentionPath(match[1])
    out.push({
      start: match.index,
      end: match.index + raw.length,
      raw,
      path: unescaped,
      basename: getMentionBasename(unescaped),
    })
  }
  return out
}

/**
 * Removes a single `@"path"` token from `text` while collapsing a redundant adjacent same-line
 * space.
 */
export function removeFileMentionToken(
  text: string,
  token: Pick<ParsedFileMentionToken, 'start' | 'end'>
): string {
  const start = Math.max(0, Math.min(text.length, token.start))
  const end = Math.max(start, Math.min(text.length, token.end))
  const before = text.slice(0, start)
  const after = text.slice(end)

  const prevChar = before.length > 0 ? before[before.length - 1] : ''
  const nextChar = after.length > 0 ? after[0] : ''
  const prevIsSpace = prevChar !== '' && SAME_LINE_SPACE_RE.test(prevChar)
  const nextIsSpace = nextChar !== '' && SAME_LINE_SPACE_RE.test(nextChar)

  if (prevIsSpace && nextIsSpace) {
    return `${before}${after.slice(1)}`
  }
  if (before.length === 0 && nextIsSpace) {
    return after.slice(1)
  }
  if (after.length === 0 && prevIsSpace) {
    return before.slice(0, -1)
  }
  return `${before}${after}`
}

function mergeHighlightIndices(indices: readonly number[]): Array<{ start: number; length: number }> {
  const ranges: Array<{ start: number; length: number }> = []
  for (const idx of indices) {
    const last = ranges.length > 0 ? ranges[ranges.length - 1] : null
    if (last && last.start + last.length === idx) {
      last.length += 1
    } else {
      ranges.push({ start: idx, length: 1 })
    }
  }
  return ranges
}

function findSubsequenceIndices(query: string, text: string, baseOffset: number): number[] | null {
  const indices: number[] = []
  let qi = 0
  for (let ti = 0; ti < text.length && qi < query.length; ti += 1) {
    if (text[ti] !== query[qi]) continue
    indices.push(baseOffset + ti)
    qi += 1
  }
  return qi === query.length && indices.length > 0 ? indices : null
}

function rangesToSegments(
  fullPath: string,
  ranges: ReadonlyArray<{ start: number; length: number }>
): HighlightSegment[] {
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const range of ranges) {
    const start = Math.max(range.start, cursor)
    const end = Math.min(range.start + range.length, fullPath.length)
    if (end <= start) continue
    if (start > cursor) {
      segments.push({ start: cursor, text: fullPath.slice(cursor, start), marked: false })
    }
    segments.push({ start, text: fullPath.slice(start, end), marked: true })
    cursor = end
  }
  if (cursor < fullPath.length) {
    segments.push({ start: cursor, text: fullPath.slice(cursor), marked: false })
  }
  return segments
}

/**
 * Splits `fullPath` into highlighted and plain runs matching `query` (case-insensitive),
 * preferring matches inside the basename before falling back to the full path.
 */
export function buildPathHighlightSegments(fullPath: string, query: string): HighlightSegment[] {
  const q = query.trim().replace(/\\/g, '/').toLowerCase()
  if (!q || !fullPath) {
    return fullPath ? [{ start: 0, text: fullPath, marked: false }] : []
  }

  const lower = fullPath.toLowerCase()
  const lastSlash = fullPath.lastIndexOf('/')
  const baseStart = lastSlash >= 0 ? lastSlash + 1 : 0
  const baseLower = lower.slice(baseStart)

  // 1. Direct substring match: prefer basename occurrence.
  const baseSubIdx = baseLower.indexOf(q)
  if (baseSubIdx >= 0) {
    return rangesToSegments(fullPath, [{ start: baseStart + baseSubIdx, length: q.length }])
  }
  const fullSubIdx = lower.indexOf(q)
  if (fullSubIdx >= 0) {
    return rangesToSegments(fullPath, [{ start: fullSubIdx, length: q.length }])
  }

  // 2. Subsequence match: prefer basename before full path.
  const baseSubseq = findSubsequenceIndices(q, baseLower, baseStart)
  if (baseSubseq) {
    return rangesToSegments(fullPath, mergeHighlightIndices(baseSubseq))
  }
  const fullSubseq = findSubsequenceIndices(q, lower, 0)
  if (fullSubseq) {
    return rangesToSegments(fullPath, mergeHighlightIndices(fullSubseq))
  }

  return [{ start: 0, text: fullPath, marked: false }]
}

function sliceSegments(
  segments: readonly HighlightSegment[],
  rangeStart: number,
  rangeEnd: number
): HighlightSegment[] {
  const out: HighlightSegment[] = []
  for (const seg of segments) {
    const segStart = seg.start
    const segEnd = seg.start + seg.text.length
    const start = Math.max(segStart, rangeStart)
    const end = Math.min(segEnd, rangeEnd)
    if (end <= start) continue
    out.push({
      start,
      text: seg.text.slice(start - segStart, end - segStart),
      marked: seg.marked,
    })
  }
  return out
}

/**
 * Slices continuous highlight segments into directory prefix and basename runs so UI rows can
 * display basename prominently while preserving exact highlight positions.
 */
export function splitPathHighlightSegments(
  fullPath: string,
  query: string
): { dirSegments: HighlightSegment[]; baseSegments: HighlightSegment[] } {
  const segments = buildPathHighlightSegments(fullPath, query)
  const lastSlash = fullPath.lastIndexOf('/')
  if (lastSlash < 0) {
    return { dirSegments: [], baseSegments: segments }
  }
  const splitAt = lastSlash + 1
  return {
    dirSegments: sliceSegments(segments, 0, splitAt),
    baseSegments: sliceSegments(segments, splitAt, fullPath.length),
  }
}

export type FileMentionKeyAction =
  | { type: 'passthrough' }
  | { type: 'prevent-only' }
  | { type: 'dismiss' }
  | { type: 'move'; nextIndex: number }
  | { type: 'select'; entry: AgentFileSuggestionEntry }

/**
 * Decides keyboard handling for the `@` file mention autocomplete popup, preventing stale
 * debounce results or empty/loading states from selecting wrong items, sending messages, or
 * tabbing focus out of the composer.
 */
export function resolveFileMentionKeyAction(input: {
  menuOpen: boolean
  query: string
  cwd: string
  resolvedQuery: string | null
  resolvedCwd: string | null
  loading: boolean
  entries: readonly AgentFileSuggestionEntry[]
  activeIndex: number
  key: string
  shiftKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
}): FileMentionKeyAction {
  if (!input.menuOpen) return { type: 'passthrough' }
  if (input.key === 'Escape') return { type: 'dismiss' }

  const isStale = input.resolvedQuery !== input.query || input.resolvedCwd !== input.cwd
  const isReady = !input.loading && !isStale
  const hasEntries = isReady && input.entries.length > 0

  if (input.key === 'ArrowDown') {
    if (!hasEntries) return { type: 'prevent-only' }
    return { type: 'move', nextIndex: (input.activeIndex + 1) % input.entries.length }
  }
  if (input.key === 'ArrowUp') {
    if (!hasEntries) return { type: 'prevent-only' }
    return {
      type: 'move',
      nextIndex: (input.activeIndex - 1 + input.entries.length) % input.entries.length,
    }
  }
  if (
    input.key === 'Tab' &&
    !input.shiftKey &&
    !input.ctrlKey &&
    !input.metaKey &&
    !input.altKey
  ) {
    if (!hasEntries) return { type: 'prevent-only' }
    const picked = input.entries[input.activeIndex] ?? input.entries[0]
    return picked ? { type: 'select', entry: picked } : { type: 'prevent-only' }
  }
  if (input.key === 'Enter' && !input.shiftKey) {
    if (!hasEntries) return { type: 'prevent-only' }
    const picked = input.entries[input.activeIndex] ?? input.entries[0]
    return picked ? { type: 'select', entry: picked } : { type: 'prevent-only' }
  }
  return { type: 'passthrough' }
}
