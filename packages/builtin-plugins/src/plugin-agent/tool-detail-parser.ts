import type { AgentToolDetail, ToolCallKind } from '@superagent/shared'

export interface DiffSegment {
  text: string
  changed: boolean
}

export interface DiffLine {
  type: 'add' | 'remove' | 'context' | 'header'
  content: string
  segments?: DiffSegment[]
}

const SHELL_WRAPPER_PREFIX_RE = /^(?:\/bin\/(?:zsh|bash|sh)\s+(?:-[a-zA-Z]+\s+)?|(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*(?:-Command|-c)\s+|cmd(?:\.exe)?\s+\/c\s+)/i
const CD_AND_PREFIX_RE = /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s+/i

export function stripShellWrapperPrefix(command: string): string {
  let rest = command.trim()
  const wrapper = rest.match(SHELL_WRAPPER_PREFIX_RE)
  if (wrapper) {
    rest = rest.slice(wrapper[0].length).trim()
    if (rest.length >= 2) {
      const first = rest[0]
      const last = rest[rest.length - 1]
      if ((first === '"' || first === "'") && last === first) {
        rest = rest.slice(1, -1).trim()
      }
    }
  }
  return rest.replace(CD_AND_PREFIX_RE, '')
}

function splitLines(text: string): string[] {
  if (!text) return []
  return text.replace(/\r\n/g, '\n').split('\n')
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

interface DiffOp<T> {
  type: 'equal' | 'add' | 'remove'
  value: T
}

function computeLcsDiff<T>(a: readonly T[], b: readonly T[], maxCells = 65_536): DiffOp<T>[] | null {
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

const FULL_CONTEXT_LINE_LIMIT = 128
const CONTEXT_LINES = 3
const REPLACEMENT_PREVIEW_LINES = 32
const OMITTED_LINE: DiffLine = { type: 'header', content: '…' }

function addWordHighlights(lines: DiffLine[]): void {
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const before = lines[i]
    const after = lines[i + 1]
    if (before.type !== 'remove' || after.type !== 'add') continue
    if (before.content.length + after.content.length > 1024) continue
    const ops = computeLcsDiff(
      splitIntoWords(before.content.slice(1)),
      splitIntoWords(after.content.slice(1)),
      16_384
    )
    if (!ops) continue
    before.segments = ops
      .filter((op) => op.type !== 'add')
      .map((op) => ({ text: op.value, changed: op.type === 'remove' }))
    after.segments = ops
      .filter((op) => op.type !== 'remove')
      .map((op) => ({ text: op.value, changed: op.type === 'add' }))
  }
}

function compactContextLines(lines: string[], hasBefore: boolean, hasAfter: boolean): DiffLine[] {
  const lead = hasBefore ? CONTEXT_LINES : 0
  const trail = hasAfter ? CONTEXT_LINES : 0
  if (lines.length <= lead + trail) {
    return lines.map((line) => ({ type: 'context', content: ` ${line}` }))
  }
  return [
    ...lines.slice(0, lead).map((line): DiffLine => ({ type: 'context', content: ` ${line}` })),
    OMITTED_LINE,
    ...lines.slice(lines.length - trail).map((line): DiffLine => ({ type: 'context', content: ` ${line}` })),
  ]
}

export function buildLineDiff(originalText: string, updatedText: string): DiffLine[] {
  const origLines = splitLines(originalText)
  const nextLines = splitLines(updatedText)
  let start = 0
  let origEnd = origLines.length
  let nextEnd = nextLines.length
  while (start < origEnd && start < nextEnd && origLines[start] === nextLines[start]) start += 1
  while (origEnd > start && nextEnd > start && origLines[origEnd - 1] === nextLines[nextEnd - 1]) {
    origEnd -= 1
    nextEnd -= 1
  }

  const leading = origLines.slice(0, start)
  const before = origLines.slice(start, origEnd)
  const after = nextLines.slice(start, nextEnd)
  const trailing = origLines.slice(origEnd)
  const compact = Math.max(origLines.length, nextLines.length) > FULL_CONTEXT_LINE_LIMIT

  if (compact && before.length === 0 && after.length === 0) return []

  const leadRows = compact
    ? compactContextLines(leading, false, true)
    : leading.map((line): DiffLine => ({ type: 'context', content: ` ${line}` }))
  const trailRows = compact
    ? compactContextLines(trailing, true, false)
    : trailing.map((line): DiffLine => ({ type: 'context', content: ` ${line}` }))

  const ops = computeLcsDiff(before, after, 65_536)
  if (!ops) {
    const preview: DiffLine[] = [
      ...before.slice(0, REPLACEMENT_PREVIEW_LINES).map((line): DiffLine => ({ type: 'remove', content: `-${line}` })),
      ...after.slice(0, REPLACEMENT_PREVIEW_LINES).map((line): DiffLine => ({ type: 'add', content: `+${line}` })),
      OMITTED_LINE,
    ]
    return [...leadRows, ...preview, ...trailRows]
  }

  const changedRows: DiffLine[] = []
  let eqBuf: string[] = []
  const flushEq = () => {
    if (eqBuf.length === 0) return
    changedRows.push(
      ...(compact
        ? compactContextLines(eqBuf, true, true)
        : eqBuf.map((line): DiffLine => ({ type: 'context', content: ` ${line}` })))
    )
    eqBuf = []
  }

  for (const op of ops) {
    if (op.type === 'equal') {
      eqBuf.push(op.value)
    } else {
      flushEq()
      changedRows.push({
        type: op.type,
        content: `${op.type === 'add' ? '+' : '-'}${op.value}`,
      })
    }
  }
  flushEq()
  addWordHighlights(changedRows)
  return [...leadRows, ...changedRows, ...trailRows]
}

export const LARGE_EDIT_SNAPSHOT_THRESHOLD_CHARS = 16_384

function computeUniqueLineAnchors(
  a: readonly string[],
  b: readonly string[]
): Array<{ ai: number; bi: number }> {
  const countA = new Map<string, number>()
  const indexA = new Map<string, number>()
  for (let i = 0; i < a.length; i += 1) {
    const line = a[i]
    const nextCount = (countA.get(line) ?? 0) + 1
    countA.set(line, nextCount)
    if (nextCount === 1) indexA.set(line, i)
  }

  const countB = new Map<string, number>()
  const indexB = new Map<string, number>()
  for (let j = 0; j < b.length; j += 1) {
    const line = b[j]
    const nextCount = (countB.get(line) ?? 0) + 1
    countB.set(line, nextCount)
    if (nextCount === 1) indexB.set(line, j)
  }

  const pairs: Array<{ ai: number; bi: number }> = []
  for (let i = 0; i < a.length; i += 1) {
    const line = a[i]
    if (countA.get(line) === 1 && countB.get(line) === 1) {
      pairs.push({ ai: indexA.get(line)!, bi: indexB.get(line)! })
    }
  }
  if (pairs.length <= 1) return pairs

  // O(K log K) Longest Increasing Subsequence on bi
  const tails: number[] = []
  const tailIndices: number[] = []
  const prevIdx = new Int32Array(pairs.length).fill(-1)

  for (let k = 0; k < pairs.length; k += 1) {
    const val = pairs[k].bi
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (tails[mid] < val) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prevIdx[k] = tailIndices[lo - 1]
    if (lo === tails.length) {
      tails.push(val)
      tailIndices.push(k)
    } else {
      tails[lo] = val
      tailIndices[lo] = k
    }
  }

  const lis: Array<{ ai: number; bi: number }> = []
  let cur = tailIndices[tailIndices.length - 1]
  while (cur >= 0) {
    lis.push(pairs[cur])
    cur = prevIdx[cur]
  }
  lis.reverse()
  return lis
}

function computeSegmentedDiffOps(
  a: readonly string[],
  b: readonly string[],
  maxCells = 65_536
): DiffOp<string>[] {
  if (a.length === 0 && b.length === 0) return []
  if (a.length === 0) return b.map((value) => ({ type: 'add', value }))
  if (b.length === 0) return a.map((value) => ({ type: 'remove', value }))
  const direct = computeLcsDiff(a, b, maxCells)
  if (direct) return direct

  const anchors = computeUniqueLineAnchors(a, b)
  if (anchors.length === 0) {
    return [
      ...a.map((value): DiffOp<string> => ({ type: 'remove', value })),
      ...b.map((value): DiffOp<string> => ({ type: 'add', value })),
    ]
  }

  const ops: DiffOp<string>[] = []
  let prevA = 0
  let prevB = 0
  const pushGap = (endA: number, endB: number) => {
    if (prevA === endA && prevB === endB) return
    const subA = a.slice(prevA, endA)
    const subB = b.slice(prevB, endB)
    const subOps = computeLcsDiff(subA, subB, maxCells)
    if (subOps) {
      ops.push(...subOps)
    } else {
      for (const value of subA) ops.push({ type: 'remove', value })
      for (const value of subB) ops.push({ type: 'add', value })
    }
  }

  for (const anchor of anchors) {
    pushGap(anchor.ai, anchor.bi)
    ops.push({ type: 'equal', value: a[anchor.ai] })
    prevA = anchor.ai + 1
    prevB = anchor.bi + 1
  }
  pushGap(a.length, b.length)
  return ops
}

export function buildCompactEditUnifiedDiff(
  before: string,
  after: string,
  filePath?: string,
  contextLines = CONTEXT_LINES
): string {
  if (before === after) return ''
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
  if (midOrig.length === 0 && midNext.length === 0) return ''

  const leadStart = Math.max(0, prefix - contextLines)
  const lead = origLines.slice(leadStart, prefix)
  const trail = origLines.slice(origEnd, Math.min(origLines.length, origEnd + contextLines))
  const midOps = computeSegmentedDiffOps(midOrig, midNext, 65_536)

  interface NumberedOp {
    type: 'equal' | 'add' | 'remove'
    value: string
    oldNo: number
    newNo: number
  }
  const stream: NumberedOp[] = []
  let oldNo = leadStart + 1
  let newNo = leadStart + 1
  for (const value of lead) {
    stream.push({ type: 'equal', value, oldNo, newNo })
    oldNo += 1
    newNo += 1
  }
  for (const op of midOps) {
    stream.push({ type: op.type, value: op.value, oldNo, newNo })
    if (op.type !== 'add') oldNo += 1
    if (op.type !== 'remove') newNo += 1
  }
  for (const value of trail) {
    stream.push({ type: 'equal', value, oldNo, newNo })
    oldNo += 1
    newNo += 1
  }

  const windows: Array<[number, number]> = []
  for (let i = 0; i < stream.length; i += 1) {
    if (stream[i].type === 'equal') continue
    const winStart = Math.max(0, i - contextLines)
    const winEnd = Math.min(stream.length, i + 1 + contextLines)
    const last = windows[windows.length - 1]
    if (last && winStart <= last[1]) {
      last[1] = Math.max(last[1], winEnd)
    } else {
      windows.push([winStart, winEnd])
    }
  }
  if (windows.length === 0) return ''

  const safePath = (filePath || 'file').replace(/[\r\n]/g, '') || 'file'
  const out: string[] = [`--- a/${safePath}`, `+++ b/${safePath}`]
  for (const [start, end] of windows) {
    let oldCount = 0
    let newCount = 0
    for (let i = start; i < end; i += 1) {
      const t = stream[i].type
      if (t !== 'add') oldCount += 1
      if (t !== 'remove') newCount += 1
    }
    const oldStart = stream[start].oldNo
    const newStart = stream[start].newNo
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`)
    for (let i = start; i < end; i += 1) {
      const op = stream[i]
      const ch = op.type === 'add' ? '+' : op.type === 'remove' ? '-' : ' '
      out.push(`${ch}${op.value}`)
    }
  }
  return out.join('\n')
}

export function compactLargeEditDetail(
  detail: AgentToolDetail | undefined
): AgentToolDetail | undefined {
  if (!detail || detail.type !== 'edit' || detail.unifiedDiff !== undefined) {
    return detail
  }
  if (typeof detail.oldString !== 'string' || typeof detail.newString !== 'string') {
    return detail
  }
  const origLen = detail.oldString.length + detail.newString.length
  if (origLen <= LARGE_EDIT_SNAPSHOT_THRESHOLD_CHARS) {
    return detail
  }
  if (detail.oldString === detail.newString) {
    return {
      type: 'edit',
      ...(detail.filePath ? { filePath: detail.filePath } : {}),
      oldString: '',
      newString: '',
    }
  }
  const unifiedDiff = buildCompactEditUnifiedDiff(
    detail.oldString,
    detail.newString,
    detail.filePath
  )
  if (unifiedDiff.length > 0 && unifiedDiff.length + 128 < origLen) {
    return {
      type: 'edit',
      ...(detail.filePath ? { filePath: detail.filePath } : {}),
      unifiedDiff,
    }
  }
  return detail
}

export function parseUnifiedDiff(diffText?: string): DiffLine[] {
  if (!diffText) return []
  const lines = splitLines(diffText)
  const hasMultipleFiles = lines.filter((l) => l.startsWith('diff --git ')).length > 1
  const out: DiffLine[] = []
  for (const line of lines) {
    if (!line.length) {
      out.push({ type: 'context', content: line })
      continue
    }
    if (line.startsWith('@@') || (hasMultipleFiles && line.startsWith('diff --git '))) {
      out.push({ type: 'header', content: line })
      continue
    }
    if (line.startsWith('+')) {
      if (!line.startsWith('+++')) out.push({ type: 'add', content: line })
      continue
    }
    if (line.startsWith('-')) {
      if (!line.startsWith('---')) out.push({ type: 'remove', content: line })
      continue
    }
    if (
      line.startsWith('diff ') ||
      line.startsWith('index ') ||
      line.startsWith('---') ||
      line.startsWith('+++')
    ) {
      continue
    }
    out.push({ type: 'context', content: line })
  }
  addWordHighlights(out)
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readStr(rec: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'string' && val.length > 0) return val
  }
  return undefined
}

function readNum(rec: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return undefined
}

export function extractTodos(
  value: unknown
): Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string }> {
  if (!isRecord(value)) return []
  const arr = Array.isArray(value.todos) ? value.todos : Array.isArray(value.steps) ? value.steps : null
  if (!arr) return []
  const out: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed'; activeForm?: string }> = []
  for (const item of arr) {
    if (!isRecord(item)) continue
    const content = readStr(item, ['content', 'title', 'label'])
    if (!content) continue
    const rawStatus = typeof item.status === 'string' ? item.status.toLowerCase() : 'pending'
    const status: 'pending' | 'in_progress' | 'completed' =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'running'
          ? 'in_progress'
          : 'pending'
    const activeForm = readStr(item, ['activeForm', 'active_form'])
    out.push({ content, status, ...(activeForm ? { activeForm } : {}) })
  }
  return out
}

export function extractPlanSteps(
  value: unknown
): Array<{
  title: string
  status: 'pending' | 'in_progress' | 'completed' | 'failed'
  priority?: 'low' | 'medium' | 'high'
}> {
  const arr = Array.isArray(value)
    ? value
    : isRecord(value)
      ? Array.isArray(value.entries)
        ? value.entries
        : Array.isArray(value.steps)
          ? value.steps
          : null
      : null
  if (!arr) return []
  const out: Array<{
    title: string
    status: 'pending' | 'in_progress' | 'completed' | 'failed'
    priority?: 'low' | 'medium' | 'high'
  }> = []
  for (const item of arr) {
    if (!isRecord(item)) continue
    const title = readStr(item, ['title', 'content', 'label'])
    if (!title) continue
    const rawStatus = typeof item.status === 'string' ? item.status.toLowerCase() : 'pending'
    const status: 'pending' | 'in_progress' | 'completed' | 'failed' =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'running'
          ? 'in_progress'
          : rawStatus === 'failed' || rawStatus === 'error'
            ? 'failed'
            : 'pending'
    const rawPriority = typeof item.priority === 'string' ? item.priority.toLowerCase() : ''
    const priority: 'low' | 'medium' | 'high' | undefined =
      rawPriority === 'low' || rawPriority === 'medium' || rawPriority === 'high'
        ? rawPriority
        : undefined
    out.push({ title, status, ...(priority ? { priority } : {}) })
  }
  return out
}

export function extractAcpDiffFromContent(content: unknown): {
  filePath?: string
  oldString?: string
  newString?: string
  unifiedDiff?: string
} | null {
  if (!Array.isArray(content)) return null
  for (const item of content) {
    if (!isRecord(item)) continue
    if (item.type === 'diff') {
      const filePath = readStr(item, ['path', 'filePath'])
      const oldString = typeof item.oldText === 'string' ? item.oldText : typeof item.old_text === 'string' ? item.old_text : undefined
      const newString = typeof item.newText === 'string' ? item.newText : typeof item.new_text === 'string' ? item.new_text : undefined
      const unifiedDiff = readStr(item, ['diff', 'unifiedDiff'])
      if (oldString !== undefined || newString !== undefined || unifiedDiff) {
        return { filePath, oldString, newString, unifiedDiff }
      }
    }
  }
  return null
}

function extractTextContent(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item)
      } else if (isRecord(item)) {
        if (item.type === 'content' && isRecord(item.content) && typeof item.content.text === 'string') {
          parts.push(item.content.text)
        } else if (item.type === 'text' && typeof item.text === 'string') {
          parts.push(item.text)
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : undefined
  }
  if (isRecord(value)) {
    return readStr(value, ['content', 'text', 'output', 'stdout'])
  }
  return undefined
}

function inferToolBaseName(name: string): string {
  const lower = name.trim().toLowerCase()
  const parts = lower.split(/[._:/-]+/).filter(Boolean)
  return parts[parts.length - 1] ?? lower
}

export function buildToolCallDetail(input: {
  name: string
  kind?: ToolCallKind
  args: unknown
  result?: unknown
  content?: unknown
  locations?: Array<{ path?: string }> | null
}): AgentToolDetail | undefined {
  const argsRec = isRecord(input.args) ? input.args : null
  const resRec = isRecord(input.result) ? input.result : null
  const lowerName = input.name.trim().toLowerCase()
  const baseName = inferToolBaseName(lowerName)
  const locPath = input.locations?.find((l) => typeof l?.path === 'string' && l.path.trim())?.path?.trim()

  // Todo / Plan detection first
  if (
    input.kind === 'todo' ||
    baseName === 'todowrite' ||
    baseName === 'todo' ||
    baseName === 'todos' ||
    lowerName.includes('update_steps') ||
    lowerName.includes('todo_write')
  ) {
    const todos = extractTodos(argsRec ?? input.args)
    if (todos.length > 0) return { type: 'todo', todos }
  }
  if (
    input.kind === 'plan' ||
    baseName === 'plan' ||
    lowerName.includes('exit_plan_mode') ||
    lowerName.includes('update_plan')
  ) {
    const steps = extractPlanSteps(argsRec ?? input.result ?? input.args)
    if (steps.length > 0) {
      return { type: 'plan', title: readStr(argsRec, ['title']), steps }
    }
  }

  // ACP structured diff content always takes priority
  const acpDiff = extractAcpDiffFromContent(input.content)
  if (acpDiff) {
    return compactLargeEditDetail({
      type: 'edit',
      filePath: acpDiff.filePath ?? locPath ?? readStr(argsRec, ['filePath', 'file_path', 'path', 'file']),
      oldString: acpDiff.oldString,
      newString: acpDiff.newString,
      unifiedDiff: acpDiff.unifiedDiff,
    })
  }

  // Explicit diff/edit fields in args
  const unifiedDiff = readStr(argsRec, ['unifiedDiff', 'diff', 'patch'])
  const oldString = readStr(argsRec, ['oldString', 'old_string', 'oldText', 'search'])
  const newString = readStr(argsRec, ['newString', 'new_string', 'newText', 'replacement'])
  const filePath = locPath ?? readStr(argsRec, ['filePath', 'file_path', 'path', 'file'])

  if (
    input.kind === 'edit' ||
    unifiedDiff !== undefined ||
    (oldString !== undefined && newString !== undefined)
  ) {
    if (unifiedDiff !== undefined || oldString !== undefined || newString !== undefined) {
      return compactLargeEditDetail({
        type: 'edit',
        filePath,
        oldString,
        newString,
        unifiedDiff,
      })
    }
    const writeContent = readStr(argsRec, ['content', 'text'])
    if (writeContent !== undefined) {
      return { type: 'write', filePath, content: writeContent }
    }
  }

  // Write file
  if (baseName === 'write' || lowerName.includes('write_file') || lowerName.includes('create_file')) {
    const content = readStr(argsRec, ['content', 'text'])
    if (filePath || content !== undefined) {
      return { type: 'write', filePath, content }
    }
  }

  // Read file
  if (input.kind === 'read' || baseName === 'read' || lowerName.includes('read_file') || lowerName.includes('view_file')) {
    const content = extractTextContent(input.result) ?? extractTextContent(input.content)
    const offset = readNum(argsRec, ['offset', 'startLine', 'start_line', 'line'])
    const limit = readNum(argsRec, ['limit', 'maxLines'])
    if (filePath || content !== undefined) {
      return { type: 'read', filePath, content, offset, limit }
    }
  }

  // Shell / Execute
  if (input.kind === 'execute' || /^(shell|bash|sh|zsh|powershell|pwsh|cmd|exec|execute|run_command)$/.test(baseName)) {
    const rawCmd = readStr(argsRec, ['command', 'cmd', 'script'])
    if (rawCmd) {
      const cwd = readStr(argsRec, ['cwd', 'directory'])
      const output =
        typeof input.result === 'string'
          ? input.result
          : readStr(resRec, ['output', 'stdout', 'text', 'content']) ??
            (resRec && typeof resRec.stderr === 'string' && resRec.stderr ? resRec.stderr : undefined) ??
            extractTextContent(input.content) ??
            null
      const exitCode =
        readNum(resRec, ['exitCode', 'exit_code', 'code']) ??
        (isRecord(resRec?.exitStatus) ? readNum(resRec.exitStatus, ['exitCode', 'exit_code']) : undefined) ??
        null
      return {
        type: 'shell',
        command: stripShellWrapperPrefix(rawCmd),
        cwd,
        output,
        exitCode,
      }
    }
  }

  // Search
  if (input.kind === 'search' || lowerName.includes('search') || baseName === 'grep' || baseName === 'glob') {
    const query = readStr(argsRec, ['query', 'pattern', 'regex', 'keyword'])
    const searchPath = readStr(argsRec, ['path', 'dir', 'directory'])
    let filePaths: string[] | undefined
    let webResults: Array<{ title: string; url: string }> | undefined
    let content: string | undefined

    if (Array.isArray(input.result)) {
      const paths: string[] = []
      const webs: Array<{ title: string; url: string }> = []
      for (const entry of input.result) {
        if (typeof entry === 'string') {
          paths.push(entry)
        } else if (isRecord(entry)) {
          if (typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url)) {
            webs.push({ title: readStr(entry, ['title', 'name']) ?? entry.url, url: entry.url })
          } else {
            const p = readStr(entry, ['path', 'filePath', 'file'])
            if (p) paths.push(p)
          }
        }
      }
      if (paths.length > 0) filePaths = paths
      if (webs.length > 0) webResults = webs
    } else if (resRec) {
      if (Array.isArray(resRec.filePaths)) {
        filePaths = resRec.filePaths.filter((p): p is string => typeof p === 'string')
      } else if (Array.isArray(resRec.files)) {
        filePaths = resRec.files.filter((p): p is string => typeof p === 'string')
      } else if (Array.isArray(resRec.entries)) {
        const entryPaths = resRec.entries
          .map((e) => (isRecord(e) ? readStr(e, ['path', 'relativePath']) : undefined))
          .filter((p): p is string => Boolean(p))
        if (entryPaths.length > 0) filePaths = entryPaths
      }
      content = readStr(resRec, ['content', 'text', 'output'])
    } else if (typeof input.result === 'string') {
      content = input.result
    } else if (input.content !== undefined) {
      content = extractTextContent(input.content)
    }

    if (query || searchPath || filePaths?.length || webResults?.length || content) {
      return {
        type: 'search',
        query,
        path: searchPath,
        filePaths,
        webResults,
        content,
      }
    }
  }

  // Fetch
  if (input.kind === 'fetch' || lowerName.includes('fetch')) {
    const url = readStr(argsRec, ['url', 'uri'])
    if (url) {
      const content = extractTextContent(input.result) ?? extractTextContent(input.content)
      return { type: 'fetch', url, content }
    }
  }

  return undefined
}
