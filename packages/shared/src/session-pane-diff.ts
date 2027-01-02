/**
 * 纯逻辑多文件 Unified / Split Diff 解析与行对齐模块。
 * 零 zod、零 node:*、零 DOM 依赖，供桌面渲染端、主进程与移动端共享。
 */

export interface PaneDiffSegment {
  text: string
  changed: boolean
}

export type PaneDiffLineType = 'add' | 'remove' | 'context' | 'header'

export interface PaneDiffLine {
  type: PaneDiffLineType
  content: string
  oldLineNo: number | null
  newLineNo: number | null
  segments?: PaneDiffSegment[]
}

export interface PaneDiffHunk {
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: PaneDiffLine[]
}

export interface ParsedDiffFile {
  path: string
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  language?: string
  isBinary: boolean
  truncated: boolean
  hunks: PaneDiffHunk[]
  unifiedDiff: string
}

export interface SplitDiffCell {
  type: 'add' | 'remove' | 'context' | 'empty'
  lineNo: number | null
  content: string
  segments?: PaneDiffSegment[]
}

export type SplitDiffRow =
  | { kind: 'hunk-header'; header: string }
  | { kind: 'pair'; left: SplitDiffCell; right: SplitDiffCell }

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  go: 'go',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  ps1: 'powershell',
  bat: 'dos',
  cmd: 'dos',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  vue: 'xml',
  svelte: 'xml',
  astro: 'xml',
  lua: 'lua',
  r: 'r',
  dart: 'dart',
  zig: 'zig',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  properties: 'ini',
  editorconfig: 'ini',
  gradle: 'java',
  svg: 'xml',
  diff: 'diff',
  patch: 'diff',
}

const LOWLIGHT_COMMON_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsonc: 'json',
  json5: 'json',
  html: 'xml',
  htm: 'xml',
  vue: 'xml',
  svelte: 'xml',
  astro: 'xml',
  svg: 'xml',
  mdx: 'markdown',
  yml: 'yaml',
  h: 'cpp',
  hpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  gradle: 'java',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  kt: 'kotlin',
  kts: 'kotlin',
  cs: 'csharp',
  patch: 'diff',
  gql: 'graphql',
  prisma: 'graphql',
  toml: 'ini',
  conf: 'ini',
  cfg: 'ini',
  env: 'ini',
  properties: 'ini',
  editorconfig: 'ini',
  ps1: 'bash',
  powershell: 'bash',
  bat: 'bash',
  cmd: 'bash',
  dos: 'bash',
  dockerfile: 'bash',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
}

export function resolveLowlightLanguageName(rawLang?: string, filePath?: string): string | null {
  const candidate = (rawLang || inferCodeLanguageFromPath(filePath) || '').toLowerCase().trim()
  if (!candidate) return null
  return LOWLIGHT_COMMON_ALIASES[candidate] ?? candidate
}

export interface HighlightHastNode {
  type?: string
  tagName?: string
  value?: string
  properties?: { className?: string[] | string }
  children?: HighlightHastNode[]
}

export interface HighlightLineToken {
  text: string
  className?: string
}

/**
 * Splits a HAST syntax tree (produced by a single `lowlight.highlight(lang, text)` call)
 * into per-line token arrays while preserving ancestor `span` `className`s across `\n`.
 */
export function splitHastToLineTokens(root: HighlightHastNode): HighlightLineToken[][] {
  const lines: HighlightLineToken[][] = [[]]

  const pushText = (text: string, className?: string) => {
    if (!text) return
    const parts = text.split('\n')
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) {
        lines.push([])
      }
      const chunk = parts[i]
      if (!chunk) continue
      const currentLine = lines[lines.length - 1]
      const prev = currentLine[currentLine.length - 1]
      if (prev && prev.className === className) {
        prev.text += chunk
      } else {
        currentLine.push(className ? { text: chunk, className } : { text: chunk })
      }
    }
  }

  const walk = (node: HighlightHastNode, parentClass?: string) => {
    if (node.type === 'text') {
      pushText(node.value ?? '', parentClass)
      return
    }
    let nextClass = parentClass
    if (node.type === 'element' && node.tagName === 'span') {
      const rawCls = node.properties?.className
      const cls = Array.isArray(rawCls)
        ? rawCls.join(' ')
        : typeof rawCls === 'string'
          ? rawCls
          : ''
      if (cls) {
        nextClass = parentClass ? `${parentClass} ${cls}` : cls
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child, nextClass)
      }
    }
  }

  walk(root, undefined)
  return lines
}

export function inferCodeLanguageFromPath(filePath?: string): string | undefined {
  if (!filePath || typeof filePath !== 'string') return undefined
  const normalized = filePath.replace(/\\/g, '/').trim()
  if (!normalized) return undefined
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  if (base === 'dockerfile') return 'dockerfile'
  if (base === 'makefile') return 'makefile'
  const dot = base.lastIndexOf('.')
  if (dot < 0 || dot === base.length - 1) return undefined
  return EXTENSION_LANGUAGE_MAP[base.slice(dot + 1)]
}

interface DiffOp<T> {
  type: 'equal' | 'add' | 'remove'
  value: T
}

function splitLines(text: string): string[] {
  if (!text) return []
  return text.replace(/\r\n?/g, '\n').split('\n')
}

function splitIntoWords(text: string): string[] {
  const out: string[] = []
  let cur = ''
  let inWord = false
  for (const ch of text) {
    const isWord = /[\w\u4e00-\u9fa5]/.test(ch)
    if (isWord !== inWord && cur) {
      out.push(cur)
      cur = ''
    }
    inWord = isWord
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

function computeBoundedLcs<T>(
  a: readonly T[],
  b: readonly T[],
  maxCells = 65_536
): DiffOp<T>[] | null {
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if (n === 0) return b.map((value) => ({ type: 'add', value }))
  if (m === 0) return a.map((value) => ({ type: 'remove', value }))
  if (n * m > maxCells) return null

  const stride = m + 1
  const dp = new Int32Array((n + 1) * stride)
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i * stride + j] = dp[(i + 1) * stride + j + 1] + 1
      } else {
        const down = dp[(i + 1) * stride + j]
        const right = dp[i * stride + j + 1]
        dp[i * stride + j] = down >= right ? down : right
      }
    }
  }

  const ops: DiffOp<T>[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', value: a[i] })
      i += 1
      j += 1
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      ops.push({ type: 'remove', value: a[i] })
      i += 1
    } else {
      ops.push({ type: 'add', value: b[j] })
      j += 1
    }
  }
  while (i < n) {
    ops.push({ type: 'remove', value: a[i] })
    i += 1
  }
  while (j < m) {
    ops.push({ type: 'add', value: b[j] })
    j += 1
  }
  return ops
}

export function computeWordDiffSegments(
  beforeText: string,
  afterText: string,
  maxCells = 16_384
): { before: PaneDiffSegment[]; after: PaneDiffSegment[] } | null {
  if (beforeText.length + afterText.length > 1024) return null
  const ops = computeBoundedLcs(splitIntoWords(beforeText), splitIntoWords(afterText), maxCells)
  if (!ops) return null
  return {
    before: ops
      .filter((op) => op.type !== 'add')
      .map((op) => ({ text: op.value, changed: op.type === 'remove' })),
    after: ops
      .filter((op) => op.type !== 'remove')
      .map((op) => ({ text: op.value, changed: op.type === 'add' })),
  }
}

export function buildUnifiedDiffFromBeforeAfter(
  before: string,
  after: string,
  filePath = 'file'
): string {
  const safePath = filePath.replace(/[\r\n]/g, '') || 'file'
  const origLines = splitLines(before)
  const nextLines = splitLines(after)

  let prefix = 0
  let origEnd = origLines.length
  let nextEnd = nextLines.length
  while (prefix < origEnd && prefix < nextEnd && origLines[prefix] === nextLines[prefix]) {
    prefix += 1
  }
  while (
    origEnd > prefix &&
    nextEnd > prefix &&
    origLines[origEnd - 1] === nextLines[nextEnd - 1]
  ) {
    origEnd -= 1
    nextEnd -= 1
  }

  const midOrig = origLines.slice(prefix, origEnd)
  const midNext = nextLines.slice(prefix, nextEnd)
  if (midOrig.length === 0 && midNext.length === 0) {
    return ''
  }

  const contextLines = 3
  const leadStart = Math.max(0, prefix - contextLines)
  const lead = origLines.slice(leadStart, prefix)
  const trail = origLines.slice(origEnd, Math.min(origLines.length, origEnd + contextLines))

  const ops =
    computeBoundedLcs(midOrig, midNext, 65_536) ?? [
      ...midOrig.map((value): DiffOp<string> => ({ type: 'remove', value })),
      ...midNext.map((value): DiffOp<string> => ({ type: 'add', value })),
    ]

  const oldStart = leadStart + 1
  const newStart = leadStart + 1
  const oldCount = lead.length + midOrig.length + trail.length
  const newCount = lead.length + midNext.length + trail.length

  const out: string[] = [
    `diff --git a/${safePath} b/${safePath}`,
    `--- a/${safePath}`,
    `+++ b/${safePath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
  ]
  for (const line of lead) out.push(` ${line}`)
  for (const op of ops) {
    if (op.type === 'equal') out.push(` ${op.value}`)
    else if (op.type === 'remove') out.push(`-${op.value}`)
    else out.push(`+${op.value}`)
  }
  for (const line of trail) out.push(` ${line}`)
  return out.join('\n')
}

function stripDiffPrefix(raw: string): string {
  const cleaned = raw.trim().replace(/^"|"$/g, '')
  if (cleaned === '/dev/null') return cleaned
  if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) return cleaned.slice(2)
  return cleaned
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/
const GIT_DIFF_HEADER_RE = /^diff --git\s+(?:"a\/([^"]+)"|a\/(\S+))\s+(?:"b\/([^"]+)"|b\/(\S+))$/

function annotateHunkWordDiffs(lines: PaneDiffLine[]): void {
  let i = 0
  while (i < lines.length) {
    if (lines[i].type !== 'remove') {
      i += 1
      continue
    }
    const removeStart = i
    while (i < lines.length && lines[i].type === 'remove') i += 1
    const addStart = i
    while (i < lines.length && lines[i].type === 'add') i += 1
    const removeCount = addStart - removeStart
    const addCount = i - addStart
    const pairCount = Math.min(removeCount, addCount)
    for (let k = 0; k < pairCount; k += 1) {
      const rem = lines[removeStart + k]
      const add = lines[addStart + k]
      const segs = computeWordDiffSegments(rem.content, add.content)
      if (segs) {
        rem.segments = segs.before
        add.segments = segs.after
      }
    }
  }
}

function parseSingleFileBlock(
  rawLines: string[],
  maxLinesPerFile: number
): ParsedDiffFile | null {
  if (rawLines.length === 0) return null

  let oldPath: string | undefined
  let newPath: string | undefined
  let status: ParsedDiffFile['status'] = 'modified'
  let isBinary = false
  let additions = 0
  let deletions = 0
  let truncated = false
  let processedLines = 0
  const hunks: PaneDiffHunk[] = []
  let currentHunk: PaneDiffHunk | null = null
  let oldLineNo = 0
  let newLineNo = 0

  for (const line of rawLines) {
    const gitMatch = GIT_DIFF_HEADER_RE.exec(line)
    if (gitMatch) {
      oldPath = gitMatch[1] ?? gitMatch[2]
      newPath = gitMatch[3] ?? gitMatch[4]
      continue
    }
    if (line.startsWith('new file mode')) {
      status = 'added'
      continue
    }
    if (line.startsWith('deleted file mode')) {
      status = 'deleted'
      continue
    }
    if (line.startsWith('rename from ')) {
      status = 'renamed'
      oldPath = line.slice('rename from '.length).trim()
      continue
    }
    if (line.startsWith('rename to ')) {
      status = 'renamed'
      newPath = line.slice('rename to '.length).trim()
      continue
    }
    if (line.startsWith('similarity index ') || line.startsWith('index ')) {
      continue
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      isBinary = true
      continue
    }
    if (!currentHunk && line.startsWith('--- ')) {
      const p = stripDiffPrefix(line.slice(4))
      if (p === '/dev/null') status = 'added'
      else oldPath = p
      continue
    }
    if (!currentHunk && line.startsWith('+++ ')) {
      const p = stripDiffPrefix(line.slice(4))
      if (p === '/dev/null') status = 'deleted'
      else newPath = p
      continue
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line)
    if (hunkMatch) {
      if (currentHunk) {
        annotateHunkWordDiffs(currentHunk.lines)
      }
      const oldStart = Number(hunkMatch[1])
      const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1
      const newStart = Number(hunkMatch[3])
      const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1
      oldLineNo = oldStart
      newLineNo = newStart
      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      }
      hunks.push(currentHunk)
      continue
    }

    if (!currentHunk) continue
    if (line === '\\ No newline at end of file') continue

    processedLines += 1
    if (processedLines > maxLinesPerFile) {
      truncated = true
      if (line.startsWith('+')) additions += 1
      else if (line.startsWith('-')) deletions += 1
      continue
    }

    if (line.startsWith('+')) {
      additions += 1
      currentHunk.lines.push({
        type: 'add',
        content: line.slice(1),
        oldLineNo: null,
        newLineNo,
      })
      newLineNo += 1
    } else if (line.startsWith('-')) {
      deletions += 1
      currentHunk.lines.push({
        type: 'remove',
        content: line.slice(1),
        oldLineNo,
        newLineNo: null,
      })
      oldLineNo += 1
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({
        type: 'context',
        content: line.slice(1),
        oldLineNo,
        newLineNo,
      })
      oldLineNo += 1
      newLineNo += 1
    } else {
      currentHunk.lines.push({
        type: 'context',
        content: line,
        oldLineNo,
        newLineNo,
      })
      oldLineNo += 1
      newLineNo += 1
    }
  }

  if (currentHunk) {
    annotateHunkWordDiffs(currentHunk.lines)
  }

  const finalPath = newPath && newPath !== '/dev/null' ? newPath : oldPath ?? 'unknown'
  const showOldPath =
    oldPath && oldPath !== '/dev/null' && oldPath !== finalPath ? oldPath : undefined

  if (status === 'modified' && showOldPath && newPath && showOldPath !== newPath) {
    status = 'renamed'
  }

  return {
    path: finalPath,
    ...(showOldPath ? { oldPath: showOldPath } : {}),
    status,
    additions,
    deletions,
    ...(inferCodeLanguageFromPath(finalPath) ? { language: inferCodeLanguageFromPath(finalPath) } : {}),
    isBinary,
    truncated,
    hunks,
    unifiedDiff: rawLines.join('\n'),
  }
}

export function parseMultiFileUnifiedDiff(
  diffText: string,
  opts?: { maxFiles?: number; maxLinesPerFile?: number }
): { files: ParsedDiffFile[]; truncated: boolean } {
  if (!diffText || !diffText.trim()) {
    return { files: [], truncated: false }
  }
  const maxFiles = opts?.maxFiles ?? 50
  const maxLinesPerFile = opts?.maxLinesPerFile ?? 1500
  const lines = splitLines(diffText)

  const blocks: string[][] = []
  let current: string[] = []
  let sawGitHeader = false

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      sawGitHeader = true
      if (current.length > 0) blocks.push(current)
      current = [line]
    } else if (
      !sawGitHeader &&
      line.startsWith('--- ') &&
      current.some((l) => l.startsWith('@@'))
    ) {
      blocks.push(current)
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length > 0) blocks.push(current)

  let truncated = false
  const limitedBlocks = blocks.length > maxFiles ? blocks.slice(0, maxFiles) : blocks
  if (blocks.length > maxFiles) truncated = true

  const files: ParsedDiffFile[] = []
  for (const blk of limitedBlocks) {
    const parsed = parseSingleFileBlock(blk, maxLinesPerFile)
    if (parsed) {
      if (parsed.truncated) truncated = true
      files.push(parsed)
    }
  }

  return { files, truncated }
}

const EMPTY_SPLIT_CELL: SplitDiffCell = {
  type: 'empty',
  lineNo: null,
  content: '',
}

export function buildSplitDiffRows(hunks: readonly PaneDiffHunk[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = []
  for (const hunk of hunks) {
    rows.push({ kind: 'hunk-header', header: hunk.header })
    let i = 0
    while (i < hunk.lines.length) {
      const line = hunk.lines[i]
      if (line.type === 'context') {
        rows.push({
          kind: 'pair',
          left: {
            type: 'context',
            lineNo: line.oldLineNo,
            content: line.content,
          },
          right: {
            type: 'context',
            lineNo: line.newLineNo,
            content: line.content,
          },
        })
        i += 1
        continue
      }
      if (line.type === 'remove' || line.type === 'add') {
        const removes: PaneDiffLine[] = []
        const adds: PaneDiffLine[] = []
        while (i < hunk.lines.length && hunk.lines[i].type === 'remove') {
          removes.push(hunk.lines[i])
          i += 1
        }
        while (i < hunk.lines.length && hunk.lines[i].type === 'add') {
          adds.push(hunk.lines[i])
          i += 1
        }
        const pairLen = Math.max(removes.length, adds.length)
        for (let k = 0; k < pairLen; k += 1) {
          const rem = removes[k]
          const add = adds[k]
          rows.push({
            kind: 'pair',
            left: rem
              ? {
                  type: 'remove',
                  lineNo: rem.oldLineNo,
                  content: rem.content,
                  ...(rem.segments ? { segments: rem.segments } : {}),
                }
              : EMPTY_SPLIT_CELL,
            right: add
              ? {
                  type: 'add',
                  lineNo: add.newLineNo,
                  content: add.content,
                  ...(add.segments ? { segments: add.segments } : {}),
                }
              : EMPTY_SPLIT_CELL,
          })
        }
        continue
      }
      i += 1
    }
  }
  return rows
}

export interface SearchHighlightSlice {
  text: string
  className?: string
  matched: boolean
}

/**
 * Splits syntax-highlighted tokens along full-line search match boundaries so queries
 * spanning multiple syntax tokens (e.g. `const foo`, `import {`, `a.b`) highlight accurately.
 */
export function splitHighlightTokensForSearch(
  tokens: readonly HighlightLineToken[] | undefined,
  fallbackLine: string,
  needleLower: string
): SearchHighlightSlice[] {
  const base: readonly HighlightLineToken[] =
    tokens && tokens.length > 0
      ? tokens
      : fallbackLine
        ? [{ text: fallbackLine }]
        : []
  if (base.length === 0) return []
  if (!needleLower) {
    return base.map((tok) => ({
      text: tok.text,
      ...(tok.className ? { className: tok.className } : {}),
      matched: false,
    }))
  }

  let fullText = ''
  for (let i = 0; i < base.length; i += 1) {
    fullText += base[i].text
  }
  const lower = fullText.toLowerCase()
  const ranges: Array<[number, number]> = []
  let pos = 0
  let hit = lower.indexOf(needleLower, pos)
  while (hit >= 0) {
    ranges.push([hit, hit + needleLower.length])
    pos = hit + needleLower.length
    hit = lower.indexOf(needleLower, pos)
  }
  if (ranges.length === 0) {
    return base.map((tok) => ({
      text: tok.text,
      ...(tok.className ? { className: tok.className } : {}),
      matched: false,
    }))
  }

  const out: SearchHighlightSlice[] = []
  let cursor = 0
  let rangeIdx = 0
  for (let i = 0; i < base.length; i += 1) {
    const tok = base[i]
    const tokStart = cursor
    const tokEnd = cursor + tok.text.length
    cursor = tokEnd
    if (!tok.text) continue

    let localPos = tokStart
    while (rangeIdx < ranges.length && ranges[rangeIdx][1] <= tokStart) {
      rangeIdx += 1
    }
    let rIdx = rangeIdx
    while (rIdx < ranges.length && ranges[rIdx][0] < tokEnd) {
      const [mStart, mEnd] = ranges[rIdx]
      const overlapStart = Math.max(tokStart, mStart)
      const overlapEnd = Math.min(tokEnd, mEnd)
      if (overlapStart > localPos) {
        out.push({
          text: tok.text.slice(localPos - tokStart, overlapStart - tokStart),
          ...(tok.className ? { className: tok.className } : {}),
          matched: false,
        })
      }
      if (overlapEnd > overlapStart) {
        out.push({
          text: tok.text.slice(overlapStart - tokStart, overlapEnd - tokStart),
          ...(tok.className ? { className: tok.className } : {}),
          matched: true,
        })
      }
      localPos = overlapEnd
      if (mEnd <= tokEnd) {
        rIdx += 1
      } else {
        break
      }
    }
    if (localPos < tokEnd) {
      out.push({
        text: tok.text.slice(localPos - tokStart),
        ...(tok.className ? { className: tok.className } : {}),
        matched: false,
      })
    }
    rangeIdx = rIdx
  }
  return out
}
