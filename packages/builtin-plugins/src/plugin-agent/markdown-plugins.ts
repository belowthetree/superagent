import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkBreaks from 'remark-breaks'
import { splitTextWithFileRefs } from '@superagent/shared'

export type TableAlignment = 'left' | 'center' | 'right'

export type MarkdownAlertType = 'note' | 'tip' | 'important' | 'warning' | 'caution'

export interface MarkdownListItem {
  text: string
  checked?: boolean
  children?: MarkdownBlock[]
}

export type MarkdownBlock =
  | { type: 'code'; lang: string; body: string }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'hr' }
  | { type: 'table'; headers: string[]; alignments: TableAlignment[]; rows: string[][] }
  | { type: 'blockquote'; blocks: MarkdownBlock[]; alertType?: MarkdownAlertType }
  | { type: 'list'; ordered: boolean; start?: number; items: MarkdownListItem[] }
  | { type: 'math'; body: string }
  | { type: 'details'; summary: string; open: boolean; blocks: MarkdownBlock[] }
  | { type: 'footnoteDefinition'; identifier: string; blocks: MarkdownBlock[] }
  | { type: 'paragraph'; text: string }

interface MdastNode {
  type: string
  value?: string
  lang?: string | null
  depth?: number
  ordered?: boolean | null
  start?: number | null
  checked?: boolean | null
  identifier?: string
  align?: Array<'left' | 'center' | 'right' | null> | null
  children?: MdastNode[]
  data?: {
    hName?: string
    hProperties?: Record<string, unknown>
    [key: string]: unknown
  }
}

export function isSafeMarkdownLinkUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('#')) {
    return trimmed.length >= 2 && !/\s/.test(trimmed)
  }
  return /^(?:https?:\/\/|mailto:)/i.test(trimmed)
}

export function isSafeMarkdownImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  if (/^https?:\/\//i.test(trimmed)) return true
  return /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i.test(trimmed)
}

export function safeMarkdownUrlTransform(url: string, key: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  if (key === 'src') {
    return isSafeMarkdownImageUrl(trimmed) ? trimmed : ''
  }
  return isSafeMarkdownLinkUrl(trimmed) ? trimmed : ''
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1
  }
  return backslashes % 2 === 1
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

export function matchFenceOpenLine(
  line: string
): { prefix: string; char: '`' | '~'; count: number } | null {
  const m = /^((?:[ \t]*>[ \t]?)*[ \t]{0,3})(`{3,}|~{3,})([^\n]*)$/.exec(line)
  if (!m) return null
  const char = m[2][0] as '`' | '~'
  // CommonMark: backtick fence info strings cannot contain backticks
  if (char === '`' && m[3].includes('`')) return null
  return {
    prefix: m[1],
    char,
    count: m[2].length,
  }
}

export function isFenceCloseLine(line: string, char: '`' | '~', count: number): boolean {
  const len = line.length
  let i = 0
  // 允许零个或多个前导引用前缀 `[ \t]*>[ \t]?`
  while (i < len) {
    let j = i
    while (j < len && (line[j] === ' ' || line[j] === '\t')) j += 1
    if (j < len && line[j] === '>') {
      j += 1
      if (j < len && (line[j] === ' ' || line[j] === '\t')) j += 1
      i = j
    } else {
      break
    }
  }
  // 最多 3 个前导空白字符
  let spaces = 0
  while (i < len && (line[i] === ' ' || line[i] === '\t') && spaces < 3) {
    i += 1
    spaces += 1
  }
  let fenceRun = 0
  while (i < len && line[i] === char) {
    i += 1
    fenceRun += 1
  }
  if (fenceRun < count) return false
  while (i < len) {
    const ch = line[i]
    if (ch !== ' ' && ch !== '\t') return false
    i += 1
  }
  return true
}

function protectCurrencyDollars(segment: string): string {
  if (!segment.includes('$')) return segment

  const isOpener = (idx: number): boolean => {
    const next = segment[idx + 1]
    return next !== undefined && !isWhitespaceChar(next)
  }

  const isCloser = (idx: number): boolean => {
    const prev = segment[idx - 1]
    const next = segment[idx + 1]
    return prev !== undefined && !isWhitespaceChar(prev) && !isAsciiDigit(next)
  }

  const dollarPositions: number[] = []
  for (let i = 0; i < segment.length; i += 1) {
    if (segment[i] !== '$') continue
    if (isEscaped(segment, i)) continue
    // Skip $$ runs here (handled before currency protection)
    if (segment[i + 1] === '$' || (i > 0 && segment[i - 1] === '$' && !isEscaped(segment, i - 1))) {
      continue
    }
    dollarPositions.push(i)
  }

  if (dollarPositions.length === 0) return segment

  const keepIndices = new Set<number>()
  let cursor = 0
  while (cursor < dollarPositions.length) {
    const openPos = dollarPositions[cursor]
    if (!isOpener(openPos)) {
      cursor += 1
      continue
    }
    let foundCloseCursor = -1
    for (let j = cursor + 1; j < dollarPositions.length; j += 1) {
      if (isCloser(dollarPositions[j])) {
        foundCloseCursor = j
        break
      }
    }
    if (foundCloseCursor >= 0) {
      keepIndices.add(openPos)
      keepIndices.add(dollarPositions[foundCloseCursor])
      cursor = foundCloseCursor + 1
    } else {
      cursor += 1
    }
  }

  const escapeIndices = new Set<number>()
  for (const pos of dollarPositions) {
    if (!keepIndices.has(pos)) escapeIndices.add(pos)
  }
  if (escapeIndices.size === 0) return segment

  let out = ''
  for (let i = 0; i < segment.length; i += 1) {
    if (escapeIndices.has(i)) {
      out += '\\$'
    } else {
      out += segment[i]
    }
  }
  return out
}

/**
 * Finds the matching closing backtick run of exact length `tickLen` starting at `fromIndex`,
 * without crossing a blank line (`\n\n`).
 */
function findClosingCodeTicks(text: string, fromIndex: number, tickLen: number): number {
  let i = fromIndex
  while (i < text.length) {
    if (text[i] === '\n' && text[i + 1] === '\n') {
      return -1
    }
    if (text[i] === '`') {
      let run = 1
      while (text[i + run] === '`') run += 1
      if (run === tickLen) return i
      i += run
      continue
    }
    i += 1
  }
  return -1
}

function findUnescapedDelimiter(text: string, delim: string, fromIndex: number): number {
  let i = fromIndex
  while (i <= text.length - delim.length) {
    if (text[i] === '\n' && text[i + 1] === '\n') return -1
    if (text.startsWith(delim, i) && !isEscaped(text, i)) return i
    i += 1
  }
  return -1
}

function processParagraphLatexAndCurrency(paragraph: string): string {
  let out = ''
  let plainBuf = ''
  let i = 0

  const flushPlain = () => {
    if (!plainBuf) return
    out += protectCurrencyDollars(plainBuf)
    plainBuf = ''
  }

  while (i < paragraph.length) {
    // Preserve inline code spans verbatim
    if (paragraph[i] === '`') {
      let tickLen = 1
      while (paragraph[i + tickLen] === '`') tickLen += 1
      const closing = findClosingCodeTicks(paragraph, i + tickLen, tickLen)
      if (closing >= 0) {
        flushPlain()
        out += paragraph.slice(i, closing + tickLen)
        i = closing + tickLen
        continue
      }
      plainBuf += paragraph.slice(i, i + tickLen)
      i += tickLen
      continue
    }

    // Preserve $$...$$ display math pairs verbatim (skip if unclosed)
    if (paragraph[i] === '$' && paragraph[i + 1] === '$' && !isEscaped(paragraph, i)) {
      const closing = findUnescapedDelimiter(paragraph, '$$', i + 2)
      if (closing >= 0) {
        flushPlain()
        out += paragraph.slice(i, closing + 2)
        i = closing + 2
        continue
      }
      plainBuf += '$$'
      i += 2
      continue
    }

    // Convert unescaped inline \[ ... \] to $$ ... $$
    if (paragraph[i] === '\\' && paragraph[i + 1] === '[' && !isEscaped(paragraph, i)) {
      const closing = findUnescapedDelimiter(paragraph, '\\]', i + 2)
      if (closing >= 0) {
        const inner = paragraph.slice(i + 2, closing).trim()
        if (inner.length > 0) {
          flushPlain()
          out += `$$${inner}$$`
          i = closing + 2
          continue
        }
      }
    }

    // Convert unescaped inline \( ... \) to $ ... $
    if (paragraph[i] === '\\' && paragraph[i + 1] === '(' && !isEscaped(paragraph, i)) {
      const closing = findUnescapedDelimiter(paragraph, '\\)', i + 2)
      if (closing >= 0) {
        const inner = paragraph.slice(i + 2, closing).trim()
        if (inner.length > 0) {
          flushPlain()
          out += `$${inner}$`
          i = closing + 2
          continue
        }
      }
    }

    plainBuf += paragraph[i]
    i += 1
  }

  flushPlain()
  return out
}

function processNonFencedLines(lines: string[]): string[] {
  const result: string[] = []
  let i = 0

  // First pass: convert sole-line and multi-line \[ ... \] blocks while preserving blockquote prefixes
  while (i < lines.length) {
    const line = lines[i]

    // Single-line sole display math: optional blockquote prefix + \[ expr \]
    const singleLineBlock = /^([ \t]*(?:>[ \t]?)*[ \t]*)\\\[([\s\S]*?)\\\][ \t]*$/.exec(line)
    if (singleLineBlock && !isEscaped(line, singleLineBlock[1].length)) {
      const prefix = singleLineBlock[1]
      const body = singleLineBlock[2].trim()
      if (body.length > 0) {
        result.push(`${prefix}$$`)
        result.push(`${prefix}${body}`)
        result.push(`${prefix}$$`)
        i += 1
        continue
      }
    }

    // Multi-line display math: optional blockquote prefix + \[ (optional rest) ... \]
    const openMatch = /^([ \t]*(?:>[ \t]?)*[ \t]*)\\\[(.*)$/.exec(line)
    if (
      openMatch &&
      !isEscaped(line, openMatch[1].length) &&
      !openMatch[2].includes('\\]')
    ) {
      const prefix = openMatch[1]
      let closeLineIdx = -1
      let closeMatch: RegExpExecArray | null = null
      for (let j = i + 1; j < lines.length; j += 1) {
        const m = /^([ \t]*(?:>[ \t]?)*[ \t]*)([\s\S]*?)\\\][ \t]*$/.exec(lines[j])
        if (m) {
          const backslashesBeforeClose = m[1].length + m[2].length
          if (!isEscaped(lines[j], backslashesBeforeClose)) {
            closeLineIdx = j
            closeMatch = m
            break
          }
        }
      }
      if (closeLineIdx > i && closeMatch) {
        const openRest = openMatch[2].trim()
        result.push(`${prefix}$$`)
        if (openRest) result.push(`${prefix}${openRest}`)
        for (let j = i + 1; j < closeLineIdx; j += 1) {
          result.push(lines[j])
        }
        const closePrefix = closeMatch[1]
        const closeBefore = closeMatch[2].trim()
        if (closeBefore) result.push(`${closePrefix}${closeBefore}`)
        result.push(`${closePrefix}$$`)
        i = closeLineIdx + 1
        continue
      }
    }

    result.push(line)
    i += 1
  }

  // Second pass: protect inline code spans, $$...$$ pairs, \(...\), inline \[...\], and currency $
  const text = result.join('\n')
  const parts: string[] = []
  let buf = ''
  let pos = 0

  const flushBuf = () => {
    if (!buf) return
    const segments = buf.split(/(\n[ \t]*\n+)/)
    for (const seg of segments) {
      if (!seg) continue
      if (/^\n[ \t]*\n+$/.test(seg)) {
        parts.push(seg)
      } else {
        parts.push(processParagraphLatexAndCurrency(seg))
      }
    }
    buf = ''
  }

  while (pos < text.length) {
    // Handle multi-line $$...$$ blocks (including ones that may contain blank lines)
    if (text[pos] === '$' && text[pos + 1] === '$' && !isEscaped(text, pos)) {
      let closePos = -1
      let scan = pos + 2
      while (scan <= text.length - 2) {
        if (text[scan] === '$' && text[scan + 1] === '$' && !isEscaped(text, scan)) {
          closePos = scan
          break
        }
        scan += 1
      }
      if (closePos >= 0) {
        flushBuf()
        parts.push(text.slice(pos, closePos + 2))
        pos = closePos + 2
        continue
      }
      buf += '$$'
      pos += 2
      continue
    }
    buf += text[pos]
    pos += 1
  }
  flushBuf()

  return parts.join('').split('\n')
}

/**
 * Preprocesses raw Markdown before parsing:
 * - Normalizes CRLF/CR line endings
 * - Converts LaTeX `\[...\]` and `\(...\)` delimiters to `$$...$$` / `$...$`
 * - Protects single currency `$` amounts (e.g. `$5 and $10`, `$5-$10`, `costs $50`)
 * - Strictly skips fenced code blocks and inline code spans
 */
export function preprocessMarkdown(markdown: string): string {
  if (!markdown) return ''
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const outLines: string[] = []
  let nonFencedBuf: string[] = []
  let activeFence: { char: '`' | '~'; count: number } | null = null

  const flushNonFenced = () => {
    if (nonFencedBuf.length === 0) return
    outLines.push(...processNonFencedLines(nonFencedBuf))
    nonFencedBuf = []
  }

  for (const line of lines) {
    if (activeFence) {
      outLines.push(line)
      if (isFenceCloseLine(line, activeFence.char, activeFence.count)) {
        activeFence = null
      }
      continue
    }
    const fence = matchFenceOpenLine(line)
    if (fence) {
      flushNonFenced()
      activeFence = { char: fence.char, count: fence.count }
      outLines.push(line)
      continue
    }
    nonFencedBuf.push(line)
  }

  flushNonFenced()
  return outLines.join('\n')
}

function walkMdast(node: MdastNode, visitor: (node: MdastNode) => void): void {
  visitor(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      walkMdast(child, visitor)
    }
  }
}

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]*$)/i

/**
 * Remark plugin that detects GitHub-style blockquote alerts:
 * `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`.
 */
export function remarkGfmAlerts() {
  return (tree: MdastNode) => {
    walkMdast(tree, (node) => {
      if (node.type !== 'blockquote' || !Array.isArray(node.children) || node.children.length === 0) {
        return
      }
      const firstChild = node.children[0]
      if (
        firstChild.type !== 'paragraph' ||
        !Array.isArray(firstChild.children) ||
        firstChild.children.length === 0
      ) {
        return
      }
      const firstInline = firstChild.children[0]
      if (firstInline.type !== 'text' || typeof firstInline.value !== 'string') {
        return
      }
      const match = ALERT_MARKER_RE.exec(firstInline.value)
      if (!match) return

      const alertType = match[1].toLowerCase() as MarkdownAlertType
      const remainder = firstInline.value.slice(match[0].length)
      const matchedNewline = match[0].includes('\n') || match[0].includes('\r')

      if (remainder.length > 0) {
        firstInline.value = remainder
      } else {
        firstChild.children.shift()
        // Defensively drop a leading break node if remarkBreaks ran earlier
        if (!matchedNewline && firstChild.children[0]?.type === 'break') {
          firstChild.children.shift()
        }
      }

      if (firstChild.children.length === 0) {
        node.children.shift()
      }

      const prevProps = node.data?.hProperties ?? {}
      node.data = {
        ...(node.data ?? {}),
        hProperties: {
          ...prevProps,
          'data-md-alert': alertType,
        },
      }
    })
  }
}

const FLOW_CONTAINER_TYPES = new Set([
  'root',
  'blockquote',
  'listItem',
  'footnoteDefinition',
  'safeDetails',
])

const PHRASING_CONTAINER_TYPES = new Set([
  'paragraph',
  'heading',
  'tableCell',
  'emphasis',
  'strong',
  'delete',
  'link',
  'safeHtmlInline',
  'safeSummary',
])

const BR_TAG_RE = /^<br\s*\/?>$/i
const INLINE_OPEN_TAG_RE = /^<(kbd|sub|sup|mark)>$/i
const INLINE_CLOSE_TAG_RE = /^<\/(kbd|sub|sup|mark)>$/i
const DETAILS_OPEN_RE =
  /^<details(\s+open(?:\s*=\s*(?:""|''|"open"|'open'|open))?)?\s*>(?:\s*<summary>([\s\S]*?)<\/summary>)?\s*$/i
const DETAILS_SINGLE_BLOCK_RE =
  /^<details(\s+open(?:\s*=\s*(?:""|''|"open"|'open'|open))?)?\s*>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>\s*$/i
const DETAILS_SINGLE_NO_SUMMARY_RE =
  /^<details(\s+open(?:\s*=\s*(?:""|''|"open"|'open'|open))?)?\s*>([\s\S]*?)<\/details>\s*$/i
const DETAILS_CLOSE_RE = /^<\/details>\s*$/i
const SUMMARY_ONLY_RE = /^<summary>([\s\S]*?)<\/summary>\s*$/i

type FragmentProcessorLike = {
  parse: (input: string) => unknown
  runSync: (node: unknown) => unknown
}

let cachedFragmentProcessorBreaks: FragmentProcessorLike | null = null
let cachedFragmentProcessorNoBreaks: FragmentProcessorLike | null = null

function getFragmentProcessor(breaks: boolean): FragmentProcessorLike {
  if (breaks) {
    if (!cachedFragmentProcessorBreaks) {
      cachedFragmentProcessorBreaks = unified()
        .use(remarkParse)
        .use(remarkGfm)
        .use(remarkMath)
        .use(remarkGfmAlerts)
        .use(remarkBreaks)
        .use(remarkSafeHtml, { breaks: true }) as unknown as FragmentProcessorLike
    }
    return cachedFragmentProcessorBreaks
  }
  if (!cachedFragmentProcessorNoBreaks) {
    cachedFragmentProcessorNoBreaks = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .use(remarkMath)
      .use(remarkGfmAlerts)
      .use(remarkSafeHtml, { breaks: false }) as unknown as FragmentProcessorLike
  }
  return cachedFragmentProcessorNoBreaks
}

function parseFragmentNodes(source: string, breaks: boolean): MdastNode[] {
  const trimmed = source.trim()
  if (!trimmed) return []
  const processor = getFragmentProcessor(breaks)
  const parsed = processor.parse(trimmed) as MdastNode
  const transformed = processor.runSync(parsed) as MdastNode
  return Array.isArray(transformed.children) ? transformed.children : []
}

function parseSummaryInlineChildren(summaryHtmlText: string, breaks: boolean): MdastNode[] {
  const nodes = parseFragmentNodes(summaryHtmlText, breaks)
  if (nodes.length === 1 && nodes[0].type === 'paragraph' && Array.isArray(nodes[0].children)) {
    return nodes[0].children
  }
  return summaryHtmlText.trim() ? [{ type: 'text', value: summaryHtmlText.trim() }] : []
}

function transformPhrasingChildren(children: MdastNode[], breaks: boolean): MdastNode[] {
  const out: MdastNode[] = []
  let i = 0

  while (i < children.length) {
    const child = children[i]

    if (child.type === 'html' && typeof child.value === 'string') {
      const trimmed = child.value.trim()

      // Exact <br> / <br/>
      if (BR_TAG_RE.test(trimmed)) {
        out.push({ type: 'break' })
        i += 1
        continue
      }

      // Allowlisted paired inline tag without attributes: <kbd>, <sub>, <sup>, <mark>
      const openMatch = INLINE_OPEN_TAG_RE.exec(trimmed)
      if (openMatch) {
        const tag = openMatch[1].toLowerCase()
        let depth = 1
        let closeIdx = -1
        for (let j = i + 1; j < children.length; j += 1) {
          const cand = children[j]
          if (cand.type === 'html' && typeof cand.value === 'string') {
            const cTrim = cand.value.trim()
            const nestedOpen = INLINE_OPEN_TAG_RE.exec(cTrim)
            if (nestedOpen && nestedOpen[1].toLowerCase() === tag) {
              depth += 1
              continue
            }
            const nestedClose = INLINE_CLOSE_TAG_RE.exec(cTrim)
            if (nestedClose && nestedClose[1].toLowerCase() === tag) {
              depth -= 1
              if (depth === 0) {
                closeIdx = j
                break
              }
            }
          }
        }
        if (closeIdx > i) {
          const inner = transformPhrasingChildren(children.slice(i + 1, closeIdx), breaks)
          out.push({
            type: 'safeHtmlInline',
            data: { hName: tag },
            children: inner,
          })
          i = closeIdx + 1
          continue
        }
      }

      // Non-allowlisted or unmatched inline HTML -> literal escaped text
      out.push({ type: 'text', value: child.value })
      i += 1
      continue
    }

    transformMdastSafeHtml(child, breaks)
    out.push(child)
    i += 1
  }

  return out
}

function buildSafeDetailsNode(
  open: boolean,
  summaryText: string | undefined,
  bodyNodes: MdastNode[],
  breaks: boolean
): MdastNode {
  const children: MdastNode[] = []
  if (summaryText !== undefined) {
    children.push({
      type: 'safeSummary',
      data: { hName: 'summary' },
      children: parseSummaryInlineChildren(summaryText, breaks),
    })
  }
  children.push(...bodyNodes)
  return {
    type: 'safeDetails',
    data: {
      hName: 'details',
      hProperties: open ? { open: true } : {},
    },
    children,
  }
}

function transformFlowChildren(children: MdastNode[], breaks: boolean): MdastNode[] {
  const out: MdastNode[] = []
  let i = 0

  while (i < children.length) {
    const child = children[i]

    if (child.type === 'html' && typeof child.value === 'string') {
      const trimmed = child.value.trim()

      // Exact <br> / <br/> at block level
      if (BR_TAG_RE.test(trimmed)) {
        out.push({ type: 'paragraph', children: [{ type: 'break' }] })
        i += 1
        continue
      }

      // Case B: compact single-block <details><summary>...</summary>...</details>
      const singleBlock = DETAILS_SINGLE_BLOCK_RE.exec(child.value)
      if (singleBlock) {
        const isOpen = Boolean(singleBlock[1])
        const summaryText = singleBlock[2]
        const bodyNodes = parseFragmentNodes(singleBlock[3], breaks)
        out.push(buildSafeDetailsNode(isOpen, summaryText, bodyNodes, breaks))
        i += 1
        continue
      }

      const singleNoSummary = DETAILS_SINGLE_NO_SUMMARY_RE.exec(child.value)
      if (singleNoSummary) {
        const isOpen = Boolean(singleNoSummary[1])
        const inner = singleNoSummary[2]
        const summaryLead = /^\s*<summary>([\s\S]*?)<\/summary>([\s\S]*)$/i.exec(inner)
        if (summaryLead) {
          const bodyNodes = parseFragmentNodes(summaryLead[2], breaks)
          out.push(buildSafeDetailsNode(isOpen, summaryLead[1], bodyNodes, breaks))
        } else {
          const bodyNodes = parseFragmentNodes(inner, breaks)
          out.push(buildSafeDetailsNode(isOpen, undefined, bodyNodes, breaks))
        }
        i += 1
        continue
      }

      // Case A: multi-block <details> ... </details>
      const openDetails = DETAILS_OPEN_RE.exec(child.value)
      if (openDetails) {
        let depth = 1
        let closeIdx = -1
        for (let j = i + 1; j < children.length; j += 1) {
          const cand = children[j]
          if (cand.type === 'html' && typeof cand.value === 'string') {
            const cVal = cand.value
            if (
              DETAILS_OPEN_RE.test(cVal) &&
              !DETAILS_SINGLE_BLOCK_RE.test(cVal) &&
              !DETAILS_SINGLE_NO_SUMMARY_RE.test(cVal)
            ) {
              depth += 1
              continue
            }
            if (DETAILS_CLOSE_RE.test(cVal)) {
              depth -= 1
              if (depth === 0) {
                closeIdx = j
                break
              }
            }
          }
        }
        if (closeIdx > i) {
          const isOpen = Boolean(openDetails[1])
          let summaryText: string | undefined = openDetails[2]
          let bodyStart = i + 1
          if (summaryText === undefined && bodyStart < closeIdx) {
            const maybeSummary = children[bodyStart]
            if (maybeSummary.type === 'html' && typeof maybeSummary.value === 'string') {
              const sm = SUMMARY_ONLY_RE.exec(maybeSummary.value)
              if (sm) {
                summaryText = sm[1]
                bodyStart += 1
              }
            }
          }
          const bodyNodes = transformFlowChildren(children.slice(bodyStart, closeIdx), breaks)
          out.push(buildSafeDetailsNode(isOpen, summaryText, bodyNodes, breaks))
          i = closeIdx + 1
          continue
        }
      }

      // Any non-allowlisted or unclosed block HTML -> literal escaped paragraph text
      out.push({
        type: 'paragraph',
        children: [{ type: 'text', value: child.value }],
      })
      i += 1
      continue
    }

    transformMdastSafeHtml(child, breaks)
    out.push(child)
    i += 1
  }

  return out
}

function transformMdastSafeHtml(node: MdastNode, breaks: boolean): void {
  if (!Array.isArray(node.children)) return

  if (FLOW_CONTAINER_TYPES.has(node.type)) {
    node.children = transformFlowChildren(node.children, breaks)
    return
  }

  if (PHRASING_CONTAINER_TYPES.has(node.type)) {
    node.children = transformPhrasingChildren(node.children, breaks)
    return
  }

  for (const child of node.children) {
    transformMdastSafeHtml(child, breaks)
  }
}

export interface RemarkSafeHtmlOptions {
  breaks?: boolean
}

/**
 * Remark plugin that implements a strict HTML allowlist without `rehype-raw`:
 * - `<br>` / `<br/>` -> MDAST `break`
 * - Paired `<kbd>`, `<sub>`, `<sup>`, `<mark>` (no attributes) -> safe inline elements
 * - `<details [open]>` / `<summary>` -> safe collapsible disclosure elements
 * - All other raw HTML (e.g. `<script>`, `<iframe>`, `<img onerror>`, `<MyComponent>`)
 *   is converted into literal text nodes so React escapes and displays them safely.
 */
export function remarkSafeHtml(options?: RemarkSafeHtmlOptions) {
  const breaks = Boolean(options?.breaks)
  return (tree: MdastNode) => {
    transformMdastSafeHtml(tree, breaks)
  }
}

function mdastToPlainText(node: MdastNode): string {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineMath') {
    return node.value ?? ''
  }
  if (node.type === 'break') return '\n'
  if (node.type === 'image') return ''
  if (!Array.isArray(node.children)) return ''
  return node.children.map(mdastToPlainText).join('')
}

function mapMdastBlocks(nodes: MdastNode[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []

  for (const node of nodes) {
    switch (node.type) {
      case 'code':
        blocks.push({
          type: 'code',
          lang: node.lang ?? '',
          body: node.value ?? '',
        })
        break
      case 'heading': {
        const depth = node.depth ?? 1
        const level = Math.min(6, Math.max(1, depth)) as 1 | 2 | 3 | 4 | 5 | 6
        blocks.push({
          type: 'heading',
          level,
          text: mdastToPlainText(node),
        })
        break
      }
      case 'thematicBreak':
        blocks.push({ type: 'hr' })
        break
      case 'table': {
        const rows = node.children ?? []
        const headerCells = rows[0]?.children ?? []
        const rawAlign = node.align ?? []
        const colCount = Math.max(headerCells.length, rawAlign.length)
        const headers = Array.from({ length: colCount }, (_, c) =>
          headerCells[c] ? mdastToPlainText(headerCells[c]) : ''
        )
        const alignments: TableAlignment[] = Array.from({ length: colCount }, (_, c) => {
          const a = rawAlign[c]
          return a === 'center' || a === 'right' ? a : 'left'
        })
        const dataRows = rows.slice(1).map((row) => {
          const cells = row.children ?? []
          return Array.from({ length: colCount }, (_, c) =>
            cells[c] ? mdastToPlainText(cells[c]) : ''
          )
        })
        blocks.push({ type: 'table', headers, alignments, rows: dataRows })
        break
      }
      case 'blockquote': {
        const rawAlert = node.data?.hProperties?.['data-md-alert']
        const alertType: MarkdownAlertType | undefined =
          rawAlert === 'note' ||
          rawAlert === 'tip' ||
          rawAlert === 'important' ||
          rawAlert === 'warning' ||
          rawAlert === 'caution'
            ? rawAlert
            : undefined
        blocks.push({
          type: 'blockquote',
          blocks: mapMdastBlocks(node.children ?? []),
          ...(alertType ? { alertType } : {}),
        })
        break
      }
      case 'list': {
        const ordered = Boolean(node.ordered)
        const items: MarkdownListItem[] = (node.children ?? []).map((li) => {
          const liChildren = li.children ?? []
          let text = ''
          let rest = liChildren
          if (liChildren[0]?.type === 'paragraph') {
            text = mdastToPlainText(liChildren[0])
            rest = liChildren.slice(1)
          }
          const childBlocks = rest.length > 0 ? mapMdastBlocks(rest) : []
          const item: MarkdownListItem = { text }
          if (typeof li.checked === 'boolean') item.checked = li.checked
          if (childBlocks.length > 0) item.children = childBlocks
          return item
        })
        blocks.push({
          type: 'list',
          ordered,
          ...(ordered && typeof node.start === 'number' ? { start: node.start } : {}),
          items,
        })
        break
      }
      case 'math':
        blocks.push({ type: 'math', body: node.value ?? '' })
        break
      case 'safeDetails': {
        const children = node.children ?? []
        let summary = ''
        let bodyNodes = children
        if (children[0]?.type === 'safeSummary') {
          summary = mdastToPlainText(children[0])
          bodyNodes = children.slice(1)
        }
        blocks.push({
          type: 'details',
          summary,
          open: Boolean(node.data?.hProperties?.open),
          blocks: mapMdastBlocks(bodyNodes),
        })
        break
      }
      case 'footnoteDefinition':
        blocks.push({
          type: 'footnoteDefinition',
          identifier: node.identifier ?? '',
          blocks: mapMdastBlocks(node.children ?? []),
        })
        break
      case 'paragraph':
        blocks.push({ type: 'paragraph', text: mdastToPlainText(node) })
        break
      default:
        break
    }
  }

  return blocks
}

const blockParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkGfmAlerts)
  .use(remarkSafeHtml)

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const preprocessed = preprocessMarkdown(markdown)
  if (!preprocessed.trim()) return []
  const parsed = blockParser.parse(preprocessed) as MdastNode
  const tree = blockParser.runSync(parsed) as MdastNode
  return mapMdastBlocks(tree.children ?? [])
}

interface HastNodeLike {
  type?: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNodeLike[]
}

function trimTrailingNewlineFromLastHastText(node: HastNodeLike): void {
  if (!Array.isArray(node.children) || node.children.length === 0) return
  const last = node.children[node.children.length - 1]
  if (last.type === 'text' && typeof last.value === 'string') {
    if (last.value.endsWith('\n')) {
      last.value = last.value.slice(0, -1)
    }
    return
  }
  trimTrailingNewlineFromLastHastText(last)
}

function extractHastNodeText(node: HastNodeLike): string {
  if (node.type === 'text' && typeof node.value === 'string') return node.value
  if (!Array.isArray(node.children) || node.children.length === 0) return ''
  let out = ''
  for (const child of node.children) {
    out += extractHastNodeText(child)
  }
  return out
}

/**
 * Marks block `<code>` inside `<pre>` with `data-md-code-block` + `data-raw-code`
 * (trimming remark-parse's trailing newline) and marks inline `<code>` nested inside `<a>`
 * with `data-md-in-link="true"` so renderers never nest buttons or grey pills inside file links.
 */
export function rehypeAnnotateCodeNodes() {
  const walk = (node: HastNodeLike, inLink: boolean) => {
    if (!Array.isArray(node.children)) return
    const isPre = node.type === 'element' && node.tagName === 'pre'
    const nextInLink = inLink || (node.type === 'element' && node.tagName === 'a')
    for (const child of node.children) {
      if (child.type === 'element' && child.tagName === 'code') {
        if (isPre) {
          trimTrailingNewlineFromLastHastText(child)
          child.properties = {
            ...(child.properties ?? {}),
            'data-md-code-block': 'true',
            'data-raw-code': extractHastNodeText(child),
          }
        } else if (nextInLink) {
          child.properties = {
            ...(child.properties ?? {}),
            'data-md-in-link': 'true',
          }
        }
      }
      walk(child, nextInLink)
    }
  }
  return (tree: HastNodeLike) => walk(tree, false)
}

const BARE_FILE_REF_SKIP_TAGS = new Set([
  'a',
  'code',
  'pre',
  'kbd',
  'script',
  'style',
  'math',
])

function hasKatexClass(node: HastNodeLike): boolean {
  const cls = node.properties?.className
  if (Array.isArray(cls)) return cls.some((c) => typeof c === 'string' && c.includes('katex'))
  return typeof cls === 'string' && cls.includes('katex')
}

/**
 * Promotes unambiguous bare file references in plain text nodes to `<a href="...">`
 * so `react-markdown`'s `urlTransform` and `components.a` handle them through the exact
 * same `sa-pane-file:` button pipeline as explicit Markdown file links.
 */
export function rehypeLinkBareFileRefs() {
  const walk = (node: HastNodeLike) => {
    if (!Array.isArray(node.children) || node.children.length === 0) return
    if (
      node.type === 'element' &&
      ((node.tagName && BARE_FILE_REF_SKIP_TAGS.has(node.tagName)) || hasKatexClass(node))
    ) {
      return
    }
    let mutated = false
    const nextChildren: HastNodeLike[] = []
    for (const child of node.children) {
      if (child.type === 'text' && typeof child.value === 'string' && child.value.length > 0) {
        const segs = splitTextWithFileRefs(child.value)
        if (segs.some((s) => s.type === 'file')) {
          mutated = true
          for (const seg of segs) {
            if (seg.type === 'text') {
              nextChildren.push({ type: 'text', value: seg.text })
            } else {
              nextChildren.push({
                type: 'element',
                tagName: 'a',
                properties: {
                  href: seg.text,
                  'data-chat-bare-file-ref': 'true',
                },
                children: [{ type: 'text', value: seg.text }],
              })
            }
          }
          continue
        }
      } else {
        walk(child)
      }
      nextChildren.push(child)
    }
    if (mutated) {
      node.children = nextChildren
    }
  }
  return (tree: HastNodeLike) => walk(tree)
}

const MAX_HAST_CACHE_ENTRIES = 160
const MAX_HAST_CACHE_TOTAL_CHARS = 512_000
const MAX_HAST_CACHE_DOC_CHARS = 32_768

interface HastCacheEntry {
  tree: HastNodeLike
  chars: number
}

const markdownHastCache = new Map<string, HastCacheEntry>()
let markdownHastCacheTotalChars = 0
let markdownHastCacheHits = 0
let markdownHastCacheMisses = 0

export function getMarkdownHastCacheStats(): {
  entries: number
  totalChars: number
  hits: number
  misses: number
} {
  return {
    entries: markdownHastCache.size,
    totalChars: markdownHastCacheTotalChars,
    hits: markdownHastCacheHits,
    misses: markdownHastCacheMisses,
  }
}

export function clearMarkdownHastCache(): void {
  markdownHastCache.clear()
  markdownHastCacheTotalChars = 0
  markdownHastCacheHits = 0
  markdownHastCacheMisses = 0
}

function clonePropertyValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length)
    for (let i = 0; i < value.length; i += 1) {
      out[i] = clonePropertyValue(value[i])
    }
    return out
  }
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(src)) {
      out[key] = clonePropertyValue(src[key])
    }
    return out
  }
  return value
}

function cloneHastTree<T extends HastNodeLike>(node: T): T {
  const copy = { ...node }
  if (node.properties) {
    copy.properties = clonePropertyValue(node.properties) as Record<string, unknown>
  }
  if (Array.isArray(node.children)) {
    const children = new Array<HastNodeLike>(node.children.length)
    for (let i = 0; i < node.children.length; i += 1) {
      children[i] = cloneHastTree(node.children[i])
    }
    copy.children = children
  }
  return copy
}

function isCacheableMarkdownDoc(doc: string): boolean {
  return doc.length > 0 && doc.length <= MAX_HAST_CACHE_DOC_CHARS && !doc.includes('[^')
}

function setHastCacheEntry(key: string, tree: HastNodeLike, chars: number): void {
  const prev = markdownHastCache.get(key)
  if (prev) {
    markdownHastCache.delete(key)
    markdownHastCacheTotalChars -= prev.chars
  }
  if (chars > MAX_HAST_CACHE_TOTAL_CHARS) return
  while (
    markdownHastCache.size > 0 &&
    (markdownHastCache.size >= MAX_HAST_CACHE_ENTRIES ||
      markdownHastCacheTotalChars + chars > MAX_HAST_CACHE_TOTAL_CHARS)
  ) {
    const oldestKey = markdownHastCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = markdownHastCache.get(oldestKey)
    markdownHastCache.delete(oldestKey)
    if (oldest) markdownHastCacheTotalChars -= oldest.chars
  }
  markdownHastCache.set(key, { tree: cloneHastTree(tree), chars })
  markdownHastCacheTotalChars += chars
}

/**
 * Creates a paired remark/rehype plugin tuple backed by a bounded HAST LRU cache.
 * Both cache store and lookup deep-clone `properties` / `children` so `react-markdown`'s
 * in-place `urlTransform` mutation never contaminates cached trees across components.
 */
export function createHastCachePlugins(modeKey: string): {
  remarkCacheLookup: () => (tree: unknown, file: { data: Record<string, unknown> }) => unknown
  rehypeCacheStore: () => (
    tree: HastNodeLike,
    file: { value?: unknown; data: Record<string, unknown> }
  ) => HastNodeLike
} {
  function remarkCacheLookup(this: {
    parser?: (doc: string, file: { value?: unknown; data: Record<string, unknown> }) => unknown
  }) {
    const proc = this
    const origParser = proc.parser
    if (typeof origParser === 'function') {
      proc.parser = (doc: string, file: { value?: unknown; data: Record<string, unknown> }) => {
        if (isCacheableMarkdownDoc(doc)) {
          const key = `${modeKey}\0${doc}`
          const hit = markdownHastCache.get(key)
          if (hit) {
            markdownHastCache.delete(key)
            markdownHastCache.set(key, hit)
            markdownHastCacheHits += 1
            file.data.__saCachedHast = cloneHastTree(hit.tree)
            return { type: 'root', children: [] }
          }
          markdownHastCacheMisses += 1
        }
        return origParser.call(proc, doc, file)
      }
    }
    return (tree: unknown, file: { data: Record<string, unknown> }) => {
      if (file.data.__saCachedHast) {
        return { type: 'root', children: [] }
      }
      return tree
    }
  }

  function rehypeCacheStore() {
    return (tree: HastNodeLike, file: { value?: unknown; data: Record<string, unknown> }) => {
      const cached = file.data.__saCachedHast as HastNodeLike | undefined
      if (cached) {
        delete file.data.__saCachedHast
        return cached
      }
      const doc = typeof file.value === 'string' ? file.value : String(file.value ?? '')
      if (isCacheableMarkdownDoc(doc)) {
        setHastCacheEntry(`${modeKey}\0${doc}`, tree, doc.length)
      }
      return tree
    }
  }

  return {
    remarkCacheLookup,
    rehypeCacheStore,
  }
}

export function isMermaidCodeLanguage(lang: string | undefined): boolean {
  const clean = (lang ?? '').trim().toLowerCase()
  return clean === 'mermaid' || clean === 'mmd'
}

/**
 * 判断指定代码块是否对应 Markdown 末尾尚未闭合的 Mermaid / mmd 代码围栏。
 * 复用 `matchFenceOpenLine` 与 `isFenceCloseLine` 跟踪任意活跃围栏（含嵌套围栏）。
 */
export function isTrailingMermaidFenceUnclosed(markdown: string, blockCode: string): boolean {
  if (!markdown) return false
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let activeFence: { char: '`' | '~'; count: number; isMermaid: boolean; prefixLen: number } | null =
    null
  let buf: string[] = []

  for (const line of lines) {
    if (activeFence !== null) {
      if (isFenceCloseLine(line, activeFence.char, activeFence.count)) {
        activeFence = null
        buf = []
      } else if (activeFence.isMermaid) {
        buf.push(activeFence.prefixLen > 0 ? line.slice(activeFence.prefixLen) : line)
      }
      continue
    }
    const open = matchFenceOpenLine(line)
    if (open) {
      const afterFence = line.slice(open.prefix.length + open.count).trim()
      const langToken = /^[^\s`~]+/.exec(afterFence)?.[0] ?? ''
      activeFence = {
        char: open.char,
        count: open.count,
        isMermaid: isMermaidCodeLanguage(langToken),
        prefixLen: open.prefix.includes('>') ? open.prefix.length : 0,
      }
      buf = []
    }
  }

  if (!activeFence || !activeFence.isMermaid) return false
  const lastUnclosedBody = buf.join('\n').replace(/\n$/, '')
  return lastUnclosedBody === blockCode.replace(/\n$/, '')
}

/**
 * 使用大于正文最长连续反引号长度（且至少 3 个）的反引号围栏安全包裹代码块。
 */
export function wrapCodeInMarkdownFence(lang: string, code: string): string {
  let maxTicks = 0
  let run = 0
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === '`') {
      run += 1
      if (run > maxTicks) maxTicks = run
    } else {
      run = 0
    }
  }
  const fence = '`'.repeat(Math.max(3, maxTicks + 1))
  const trimmedCode = code.endsWith('\n') ? code.slice(0, -1) : code
  return `${fence}${lang.trim()}\n${trimmedCode}\n${fence}`
}
