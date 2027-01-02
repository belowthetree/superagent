import type {
  AgentEvent,
  AgentMessageBlock,
  AgentSessionMessage,
  AgentToolCallRecord,
  ToolCallKind,
} from '@superagent/shared'

export interface ToolCallMetaInput {
  acpKind?: string | null
  title?: string
  locations?: Array<{ path?: string }> | null
}

export interface ToolCallDisplayInfo {
  kind: ToolCallKind
  displayName: string
  summary?: string
}

export interface WorkBlocksSummary {
  thoughtCount: number
  editedFileCount: number
  commandCount: number
  readFileCount: number
  searchCount: number
  otherToolCount: number
  label: string
}

export interface ConversationTurn {
  entryKind: 'turn'
  id: string
  userMessage?: AgentSessionMessage
  assistantMessages: AgentSessionMessage[]
  workBlocks: AgentMessageBlock[]
  finalReplyBlocks: Array<Extract<AgentMessageBlock, { kind: 'text' }>>
  trailingBlocks: AgentMessageBlock[]
  assistantMeta?: {
    model?: string
    runtimeId?: string
    createdAt: number
  }
  copyText: string
}

export type ConversationEntry =
  | { entryKind: 'summary'; id: string; message: AgentSessionMessage }
  | { entryKind: 'error'; id: string; message: AgentSessionMessage; retryPrompt?: string }
  | ConversationTurn

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readString(rec: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!rec) return undefined
  for (const k of keys) {
    const val = rec[k]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

function readNumber(rec: Record<string, unknown> | null, keys: readonly string[]): number | undefined {
  if (!rec) return undefined
  for (const k of keys) {
    const val = rec[k]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return undefined
}

function normalizeSingleLine(text: string, maxLen = 180): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, maxLen - 1)}…`
}

const GENERIC_CHECKLIST_LABELS = new Set([
  '执行计划',
  '任务清单',
  'execution plan',
  'task list',
  'plan',
  'todo',
  'todos',
])

function isGenericChecklistLabel(text: string): boolean {
  return GENERIC_CHECKLIST_LABELS.has(text.trim().toLowerCase())
}

function normalizeAcpKind(rawKind: string | null | undefined): ToolCallKind | undefined {
  if (!rawKind) return undefined
  switch (rawKind.trim().toLowerCase()) {
    case 'read':
      return 'read'
    case 'edit':
      return 'edit'
    case 'delete':
      return 'delete'
    case 'execute':
      return 'execute'
    case 'search':
      return 'search'
    case 'fetch':
      return 'fetch'
    case 'think':
      return 'think'
    case 'todo':
      return 'todo'
    case 'plan':
      return 'plan'
    default:
      return undefined
  }
}

function inferKindFromName(name: string): ToolCallKind {
  const lower = typeof name === 'string' ? name.trim().toLowerCase() : ''
  if (!lower) return 'other'
  if (/(?:^|[._:/-])(todo|todos|todowrite|todo_write|update_steps)$/.test(lower)) {
    return 'todo'
  }
  if (/(?:^|[._:/-])(plan|update_plan|exit_plan_mode)$/.test(lower)) {
    return 'plan'
  }
  if (/(?:^|[._:/-])(shell|bash|sh|zsh|powershell|pwsh|cmd|exec|execute|terminal|run_command)$/.test(lower)) {
    return 'execute'
  }
  if (/(?:^|[._:/-])(read|read_file|view_file|cat|open_file)$/.test(lower)) {
    return 'read'
  }
  if (
    /(?:^|[._:/-])(edit|edit_file|write|write_file|patch|apply_patch|replace|str_replace|modify)$/.test(
      lower
    )
  ) {
    return 'edit'
  }
  if (/(?:^|[._:/-])(delete|delete_file|remove|rm|unlink)$/.test(lower)) {
    return 'delete'
  }
  if (/(?:^|[._:/-])(search|grep|glob|find|ripgrep|web_search|search_files|list_dir)$/.test(lower)) {
    return 'search'
  }
  if (/(?:^|[._:/-])(fetch|web_fetch|http_get|curl|browse)$/.test(lower)) {
    return 'fetch'
  }
  if (/(?:^|[._:/-])(think|thinking|thought|reasoning)$/.test(lower)) {
    return 'think'
  }
  return 'other'
}

export function deriveToolCallMeta(
  name: string,
  args: unknown,
  opts?: ToolCallMetaInput
): { kind: ToolCallKind; summary?: string } {
  const kind = normalizeAcpKind(opts?.acpKind) ?? inferKindFromName(name)
  const rec = isRecord(args) ? args : null
  const cleanTitle =
    typeof opts?.title === 'string' &&
    opts.title.trim() &&
    opts.title.trim().toLowerCase() !== name.trim().toLowerCase()
      ? opts.title.trim()
      : undefined
  const firstLocation = opts?.locations?.find((l) => typeof l?.path === 'string' && l.path.trim())
    ?.path?.trim()

  let summary: string | undefined
  switch (kind) {
    case 'execute': {
      const cmd = readString(rec, ['command', 'cmd', 'script']) ?? cleanTitle
      if (cmd) summary = normalizeSingleLine(cmd, 240)
      break
    }
    case 'read':
    case 'edit':
    case 'delete': {
      const filePath =
        firstLocation ?? readString(rec, ['filePath', 'file_path', 'path', 'file']) ?? cleanTitle
      if (filePath) {
        const line = kind === 'read' ? readNumber(rec, ['offset', 'line', 'startLine']) : undefined
        summary = line !== undefined && line > 0 ? `${filePath}:${line}` : filePath
      }
      break
    }
    case 'search': {
      const q = readString(rec, ['query', 'pattern', 'regex', 'keyword', 'path']) ?? cleanTitle
      if (q) summary = normalizeSingleLine(q, 140)
      break
    }
    case 'fetch': {
      const url = readString(rec, ['url', 'uri']) ?? cleanTitle
      if (url) summary = normalizeSingleLine(url, 180)
      break
    }
    case 'todo':
    case 'plan': {
      const titleCandidate = cleanTitle ?? readString(rec, ['title', 'name', 'summary'])
      if (titleCandidate && !isGenericChecklistLabel(titleCandidate)) {
        summary = normalizeSingleLine(titleCandidate, 120)
      }
      break
    }
    case 'think':
    case 'other':
    default: {
      const fallback =
        cleanTitle ??
        readString(rec, [
          'workspaceId',
          'sessionId',
          'name',
          'title',
          'path',
          'filePath',
          'url',
          'query',
          'prompt',
          'summary',
          'command',
          'pluginId',
        ])
      if (fallback) summary = normalizeSingleLine(fallback, 120)
      break
    }
  }

  return { kind, ...(summary ? { summary } : {}) }
}

function isWindowsStylePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.includes('\\')
}

export function stripWorkspaceCwdPrefix(filePath: string, cwd?: string): string {
  const cleanFile = filePath.trim()
  const cleanCwd = cwd?.trim()
  if (!cleanFile || !cleanCwd) return cleanFile

  const win = isWindowsStylePath(cleanFile) || isWindowsStylePath(cleanCwd)
  const normFile = cleanFile.replace(/\\/g, '/')
  const normCwd = cleanCwd.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normCwd) return cleanFile

  const cmpFile = win ? normFile.toLowerCase() : normFile
  const cmpCwd = win ? normCwd.toLowerCase() : normCwd

  if (cmpFile === cmpCwd) return '.'
  if (cmpFile.startsWith(`${cmpCwd}/`)) {
    return normFile.slice(normCwd.length + 1)
  }
  return cleanFile
}

function stripPathSummary(summary: string, cwd?: string): string {
  const m = /^(.*)(:\d+)$/.exec(summary)
  if (m) {
    return `${stripWorkspaceCwdPrefix(m[1], cwd)}${m[2]}`
  }
  return stripWorkspaceCwdPrefix(summary, cwd)
}

export function formatToolCallDisplay(
  call: AgentToolCallRecord,
  cwd?: string
): ToolCallDisplayInfo {
  const derived = deriveToolCallMeta(call.name, call.args, {
    acpKind: call.kind,
    title: call.title,
  })
  const kind = call.kind ?? derived.kind
  const rawSummary = call.summary ?? derived.summary

  switch (kind) {
    case 'execute':
      return {
        kind,
        displayName: 'Shell',
        ...(rawSummary ? { summary: rawSummary } : {}),
      }
    case 'read':
      return {
        kind,
        displayName: '读取',
        ...(rawSummary ? { summary: stripPathSummary(rawSummary, cwd) } : {}),
      }
    case 'edit':
      return {
        kind,
        displayName: '编辑',
        ...(rawSummary ? { summary: stripPathSummary(rawSummary, cwd) } : {}),
      }
    case 'delete':
      return {
        kind,
        displayName: '删除',
        ...(rawSummary ? { summary: stripPathSummary(rawSummary, cwd) } : {}),
      }
    case 'search':
      return {
        kind,
        displayName: '搜索',
        ...(rawSummary ? { summary: rawSummary } : {}),
      }
    case 'fetch':
      return {
        kind,
        displayName: '抓取',
        ...(rawSummary ? { summary: rawSummary } : {}),
      }
    case 'think':
      return {
        kind,
        displayName: '思考',
        ...(rawSummary ? { summary: rawSummary } : {}),
      }
    case 'todo': {
      const explicitSummary =
        call.summary && !isGenericChecklistLabel(call.summary) ? call.summary : undefined
      let summary = explicitSummary
      if (!summary && call.detail?.type === 'todo' && Array.isArray(call.detail.todos) && call.detail.todos.length > 0) {
        const done = call.detail.todos.filter((t) => t?.status === 'completed').length
        summary = `${done}/${call.detail.todos.length}`
      }
      if (!summary && rawSummary && !isGenericChecklistLabel(rawSummary)) {
        summary = rawSummary
      }
      return {
        kind,
        displayName: '任务清单',
        ...(summary ? { summary } : {}),
      }
    }
    case 'plan': {
      const explicitSummary =
        call.summary && !isGenericChecklistLabel(call.summary) ? call.summary : undefined
      let summary = explicitSummary
      if (!summary && call.detail?.type === 'plan' && Array.isArray(call.detail.steps) && call.detail.steps.length > 0) {
        const done = call.detail.steps.filter((s) => s?.status === 'completed').length
        const title = typeof call.detail.title === 'string' ? call.detail.title.trim() : ''
        summary =
          title && !isGenericChecklistLabel(title)
            ? `${normalizeSingleLine(title, 80)} (${done}/${call.detail.steps.length})`
            : `${done}/${call.detail.steps.length}`
      }
      if (!summary && rawSummary && !isGenericChecklistLabel(rawSummary)) {
        summary = rawSummary
      }
      return {
        kind,
        displayName: '执行计划',
        ...(summary ? { summary } : {}),
      }
    }
    case 'other':
    default:
      return {
        kind,
        displayName: call.name,
        ...(rawSummary ? { summary: rawSummary } : {}),
      }
  }
}

function isEmptyPlainObject(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  )
}

function mergeToolCallRecord(
  prev: AgentToolCallRecord,
  incoming: AgentToolCallRecord
): AgentToolCallRecord {
  const mergedArgs =
    isEmptyPlainObject(incoming.args) && !isEmptyPlainObject(prev.args)
      ? prev.args
      : incoming.args !== undefined
        ? incoming.args
        : prev.args
  const mergedProgress =
    incoming.progressMessages && incoming.progressMessages.length > 0
      ? incoming.progressMessages
      : prev.progressMessages

  const mergedLocations =
    incoming.locations && incoming.locations.length > 0 ? incoming.locations : prev.locations

  return {
    ...prev,
    ...incoming,
    name: incoming.name || prev.name,
    kind: incoming.kind && incoming.kind !== 'other' ? incoming.kind : (prev.kind ?? incoming.kind),
    title: incoming.title || prev.title,
    summary: incoming.summary || prev.summary,
    detail: incoming.detail ?? prev.detail,
    ...(mergedLocations && mergedLocations.length > 0 ? { locations: mergedLocations } : {}),
    args: mergedArgs,
    ...(mergedProgress && mergedProgress.length > 0 ? { progressMessages: mergedProgress } : {}),
  }
}

export function applyAgentEventToBlocks(
  blocks: readonly AgentMessageBlock[],
  ev: AgentEvent
): AgentMessageBlock[] {
  switch (ev.type) {
    case 'reasoning-delta': {
      if (!ev.delta) return blocks as AgentMessageBlock[]
      const last = blocks[blocks.length - 1]
      if (last && last.kind === 'thought') {
        const next = blocks.slice()
        next[next.length - 1] = { ...last, text: last.text + ev.delta }
        return next
      }
      return [
        ...blocks,
        {
          kind: 'thought',
          id: `blk-th-${blocks.length}-${ev.ts.toString(36)}`,
          text: ev.delta,
        },
      ]
    }
    case 'text-delta': {
      if (!ev.delta) return blocks as AgentMessageBlock[]
      const last = blocks[blocks.length - 1]
      if (last && last.kind === 'text') {
        const next = blocks.slice()
        next[next.length - 1] = { ...last, text: last.text + ev.delta }
        return next
      }
      return [
        ...blocks,
        {
          kind: 'text',
          id: `blk-tx-${blocks.length}-${ev.ts.toString(36)}`,
          text: ev.delta,
        },
      ]
    }
    case 'tool-call': {
      const idx = blocks.findIndex(
        (b) => b.kind === 'tool-call' && b.toolCall.id === ev.toolCall.id
      )
      if (idx >= 0) {
        const existing = blocks[idx] as Extract<AgentMessageBlock, { kind: 'tool-call' }>
        const next = blocks.slice()
        next[idx] = {
          kind: 'tool-call',
          toolCall: mergeToolCallRecord(existing.toolCall, ev.toolCall),
        }
        return next
      }
      return [...blocks, { kind: 'tool-call', toolCall: { ...ev.toolCall } }]
    }
    case 'tool-progress': {
      const msg = ev.message.trim()
      if (!msg) return blocks as AgentMessageBlock[]
      const idx = blocks.findIndex(
        (b) => b.kind === 'tool-call' && b.toolCall.id === ev.toolCallId
      )
      if (idx < 0) return blocks as AgentMessageBlock[]
      const existing = blocks[idx] as Extract<AgentMessageBlock, { kind: 'tool-call' }>
      const prevList = existing.toolCall.progressMessages ?? []
      if (prevList[prevList.length - 1] === msg) {
        return blocks as AgentMessageBlock[]
      }
      const next = blocks.slice()
      next[idx] = {
        kind: 'tool-call',
        toolCall: {
          ...existing.toolCall,
          progressMessages: [...prevList, msg],
        },
      }
      return next
    }
    case 'tool-result': {
      const idx = blocks.findIndex(
        (b) => b.kind === 'tool-call' && b.toolCall.id === ev.toolCallId
      )
      if (idx < 0) return blocks as AgentMessageBlock[]
      const existing = blocks[idx] as Extract<AgentMessageBlock, { kind: 'tool-call' }>
      const next = blocks.slice()
      next[idx] = {
        kind: 'tool-call',
        toolCall: {
          ...existing.toolCall,
          status: ev.ok ? 'ok' : ev.error?.includes('拒绝') ? 'denied' : 'error',
          result: ev.result,
          error: ev.error,
          detail: ev.detail ?? existing.toolCall.detail,
          truncated: ev.truncated,
          durationMs: ev.durationMs,
        },
      }
      return next
    }
    default:
      return blocks as AgentMessageBlock[]
  }
}

export function summarizeWorkBlocks(
  blocks: readonly AgentMessageBlock[],
  cwd?: string
): WorkBlocksSummary {
  const editedFiles = new Set<string>()
  const readFiles = new Set<string>()
  let thoughtCount = 0
  let commandCount = 0
  let searchCount = 0
  let otherToolCount = 0

  for (const block of blocks) {
    if (block.kind === 'thought') {
      if (block.text.trim()) thoughtCount += 1
      continue
    }
    if (block.kind !== 'tool-call') continue
    const info = formatToolCallDisplay(block.toolCall, cwd)
    switch (info.kind) {
      case 'edit':
      case 'delete':
        editedFiles.add(info.summary || `${block.toolCall.id}`)
        break
      case 'execute':
        commandCount += 1
        break
      case 'read':
        readFiles.add(info.summary || `${block.toolCall.id}`)
        break
      case 'search':
        searchCount += 1
        break
      default:
        otherToolCount += 1
        break
    }
  }

  const parts: string[] = []
  if (editedFiles.size > 0) parts.push(`编辑 ${editedFiles.size} 个文件`)
  if (commandCount > 0) parts.push(`执行 ${commandCount} 条命令`)
  if (readFiles.size > 0) parts.push(`读取 ${readFiles.size} 个文件`)
  if (searchCount > 0) parts.push(`搜索 ${searchCount} 次`)
  if (otherToolCount > 0) parts.push(`调用 ${otherToolCount} 个工具`)

  const label =
    parts.length > 0 ? parts.join('、') : thoughtCount > 0 ? '思考过程' : '过程详情'

  return {
    thoughtCount,
    editedFileCount: editedFiles.size,
    commandCount,
    readFileCount: readFiles.size,
    searchCount,
    otherToolCount,
    label,
  }
}

function extractLegacyAssistantBlocks(
  msg: AgentSessionMessage,
  isLastInTurn: boolean
): AgentMessageBlock[] {
  if (Array.isArray(msg.blocks) && msg.blocks.length > 0) {
    return msg.blocks.filter((b) => {
      if (!b || typeof b !== 'object') return false
      if (b.kind === 'tool-call') return Boolean(b.toolCall && typeof b.toolCall === 'object')
      return typeof b.text === 'string' && b.text.trim().length > 0
    })
  }

  const out: AgentMessageBlock[] = []
  if (typeof msg.reasoning === 'string' && msg.reasoning.trim()) {
    out.push({ kind: 'thought', id: `${msg.id}-th`, text: msg.reasoning })
  }
  const hasTools = Boolean(Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0)
  const hasText = Boolean(typeof msg.content === 'string' && msg.content.trim())

  if (hasTools && hasText && isLastInTurn) {
    // 兼容旧格式单条记录（例如外接 ACP 同时保存了 content 与 toolCalls）：工具在上，最终答复在下
    for (const tc of msg.toolCalls!) {
      if (tc && typeof tc === 'object') out.push({ kind: 'tool-call', toolCall: tc })
    }
    out.push({ kind: 'text', id: `${msg.id}-tx`, text: msg.content })
    return out
  }

  if (hasText) {
    out.push({ kind: 'text', id: `${msg.id}-tx`, text: msg.content })
  }
  if (hasTools) {
    for (const tc of msg.toolCalls!) {
      if (tc && typeof tc === 'object') out.push({ kind: 'tool-call', toolCall: tc })
    }
  }
  return out
}

function flushTurn(
  userMessage: AgentSessionMessage | undefined,
  assistantMessages: AgentSessionMessage[],
  fallbackIdx: number
): ConversationTurn {
  const allBlocks: AgentMessageBlock[] = []
  assistantMessages.forEach((msg, idx) => {
    const isLast = idx === assistantMessages.length - 1
    allBlocks.push(...extractLegacyAssistantBlocks(msg, isLast))
  })

  let lastTextIdx = -1
  for (let i = allBlocks.length - 1; i >= 0; i -= 1) {
    const b = allBlocks[i]
    if (b.kind === 'text' && typeof b.text === 'string' && b.text.trim().length > 0) {
      lastTextIdx = i
      break
    }
  }

  let finalStartIdx = lastTextIdx
  while (finalStartIdx > 0) {
    const prev = allBlocks[finalStartIdx - 1]
    if (prev.kind === 'text' && typeof prev.text === 'string' && prev.text.trim().length > 0) {
      finalStartIdx -= 1
    } else {
      break
    }
  }

  const workBlocks = finalStartIdx >= 0 ? allBlocks.slice(0, finalStartIdx) : allBlocks
  const finalReplyBlocks =
    finalStartIdx >= 0
      ? (allBlocks.slice(finalStartIdx, lastTextIdx + 1) as Array<
          Extract<AgentMessageBlock, { kind: 'text' }>
        >)
      : []
  const trailingBlocks = lastTextIdx >= 0 ? allBlocks.slice(lastTextIdx + 1) : []

  const lastAssistant = assistantMessages[assistantMessages.length - 1]
  const assistantMeta = lastAssistant
    ? {
        model: lastAssistant.model,
        runtimeId: lastAssistant.runtimeId,
        createdAt: lastAssistant.createdAt,
      }
    : undefined

  return {
    entryKind: 'turn',
    id: userMessage?.id ?? assistantMessages[0]?.id ?? `turn-${fallbackIdx}`,
    userMessage,
    assistantMessages,
    workBlocks,
    finalReplyBlocks,
    trailingBlocks,
    assistantMeta,
    copyText: finalReplyBlocks.map((b) => b.text).join('\n\n'),
  }
}

export interface ConversationEntryRange {
  id: string
  messageIndices: number[]
}

export function computeConversationEntryRanges(
  messages: readonly AgentSessionMessage[]
): ConversationEntryRange[] {
  const ranges: ConversationEntryRange[] = []
  let currentUserIdx: number | undefined
  let currentAssistantIndices: number[] = []
  let turnSeq = 0

  const commit = () => {
    if (currentUserIdx === undefined && currentAssistantIndices.length === 0) return
    const messageIndices =
      currentUserIdx !== undefined
        ? [currentUserIdx, ...currentAssistantIndices]
        : [...currentAssistantIndices]
    const id =
      currentUserIdx !== undefined
        ? messages[currentUserIdx].id
        : (messages[currentAssistantIndices[0]]?.id ?? `turn-${turnSeq}`)
    ranges.push({ id, messageIndices })
    turnSeq += 1
    currentUserIdx = undefined
    currentAssistantIndices = []
  }

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg.kind === 'summary') {
      commit()
      ranges.push({ id: msg.id, messageIndices: [i] })
      continue
    }
    if (msg.kind === 'error') {
      commit()
      ranges.push({ id: msg.id, messageIndices: [i] })
      continue
    }
    if (msg.role === 'tool' || msg.role === 'system') {
      continue
    }
    if (msg.role === 'user') {
      commit()
      currentUserIdx = i
      continue
    }
    if (msg.role === 'assistant') {
      currentAssistantIndices.push(i)
    }
  }
  commit()

  return ranges
}

export function buildConversationTurns(
  messages: readonly AgentSessionMessage[]
): ConversationEntry[] {
  const entries: ConversationEntry[] = []
  let currentUser: AgentSessionMessage | undefined
  let currentAssistants: AgentSessionMessage[] = []
  let lastUserPrompt: string | undefined
  let turnSeq = 0

  const commit = () => {
    if (!currentUser && currentAssistants.length === 0) return
    entries.push(flushTurn(currentUser, currentAssistants, turnSeq))
    turnSeq += 1
    currentUser = undefined
    currentAssistants = []
  }

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    if (msg.kind === 'summary') {
      commit()
      entries.push({ entryKind: 'summary', id: msg.id, message: msg })
      continue
    }
    if (msg.kind === 'error') {
      commit()
      entries.push({
        entryKind: 'error',
        id: msg.id,
        message: msg,
        ...(lastUserPrompt ? { retryPrompt: lastUserPrompt } : {}),
      })
      continue
    }
    if (msg.role === 'tool' || msg.role === 'system') {
      continue
    }
    if (msg.role === 'user') {
      commit()
      currentUser = msg
      lastUserPrompt = msg.content
      continue
    }
    if (msg.role === 'assistant') {
      currentAssistants.push(msg)
    }
  }
  commit()

  return entries
}

function areStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function areJsonValuesEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true
  if (depth >= 8) return false
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!areJsonValuesEqual(a[i], b[i], depth + 1)) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA)
  const keysB = Object.keys(objB)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false
    if (!areJsonValuesEqual(objA[k], objB[k], depth + 1)) return false
  }
  return true
}

function areLocationsEqual(
  a: ReadonlyArray<{ path?: string; line?: number }> | undefined,
  b: ReadonlyArray<{ path?: string; line?: number }> | undefined
): boolean {
  if (a === b) return true
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false
  if (!a || !b) return true
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].path !== b[i].path || a[i].line !== b[i].line) return false
  }
  return true
}

function areBlocksEquivalent(a: AgentMessageBlock, b: AgentMessageBlock): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  if (a.kind === 'tool-call' && b.kind === 'tool-call') {
    const tcA = a.toolCall
    const tcB = b.toolCall
    if (tcA === tcB) return true
    return (
      tcA.id === tcB.id &&
      tcA.name === tcB.name &&
      tcA.status === tcB.status &&
      tcA.summary === tcB.summary &&
      tcA.error === tcB.error &&
      tcA.truncated === tcB.truncated &&
      tcA.detailDeferred === tcB.detailDeferred &&
      tcA.durationMs === tcB.durationMs &&
      tcA.title === tcB.title &&
      areStringArraysEqual(tcA.progressMessages, tcB.progressMessages) &&
      areLocationsEqual(tcA.locations, tcB.locations) &&
      areJsonValuesEqual(tcA.args, tcB.args) &&
      areJsonValuesEqual(tcA.detail, tcB.detail) &&
      areJsonValuesEqual(tcA.result, tcB.result)
    )
  }
  if ((a.kind === 'text' || a.kind === 'thought') && (b.kind === 'text' || b.kind === 'thought')) {
    return a.id === b.id && a.text === b.text
  }
  return false
}

function areBlockArraysEquivalent(
  a: readonly AgentMessageBlock[],
  b: readonly AgentMessageBlock[]
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!areBlocksEquivalent(a[i], b[i])) return false
  }
  return true
}

function areMessagesAttachmentsEqual(
  a: AgentSessionMessage | undefined,
  b: AgentSessionMessage | undefined
): boolean {
  const attA = a?.attachments
  const attB = b?.attachments
  if (attA === attB) return true
  if ((attA?.length ?? 0) !== (attB?.length ?? 0)) return false
  if (!attA || !attB) return true
  for (let i = 0; i < attA.length; i += 1) {
    if (attA[i].id !== attB[i].id) return false
  }
  return true
}

function areConversationEntriesEquivalent(a: ConversationEntry, b: ConversationEntry): boolean {
  if (a === b) return true
  if (a.entryKind !== b.entryKind || a.id !== b.id) return false
  if (a.entryKind === 'summary' && b.entryKind === 'summary') {
    return (
      a.message.id === b.message.id &&
      a.message.content === b.message.content &&
      a.message.createdAt === b.message.createdAt &&
      a.message.seedMeta?.syncedToExternal === b.message.seedMeta?.syncedToExternal
    )
  }
  if (a.entryKind === 'error' && b.entryKind === 'error') {
    return (
      a.message.id === b.message.id &&
      a.message.content === b.message.content &&
      a.message.createdAt === b.message.createdAt &&
      a.message.runtimeId === b.message.runtimeId &&
      a.retryPrompt === b.retryPrompt
    )
  }
  if (a.entryKind === 'turn' && b.entryKind === 'turn') {
    const ua = a.userMessage
    const ub = b.userMessage
    if (
      ua?.id !== ub?.id ||
      ua?.content !== ub?.content ||
      ua?.createdAt !== ub?.createdAt ||
      !areMessagesAttachmentsEqual(ua, ub)
    ) {
      return false
    }
    if (
      a.assistantMeta?.model !== b.assistantMeta?.model ||
      a.assistantMeta?.runtimeId !== b.assistantMeta?.runtimeId ||
      a.assistantMeta?.createdAt !== b.assistantMeta?.createdAt
    ) {
      return false
    }
    if (a.copyText !== b.copyText) return false
    if (a.assistantMessages.length !== b.assistantMessages.length) return false
    for (let i = 0; i < a.assistantMessages.length; i += 1) {
      const ma = a.assistantMessages[i]
      const mb = b.assistantMessages[i]
      if (
        ma.id !== mb.id ||
        ma.content !== mb.content ||
        ma.reasoning !== mb.reasoning ||
        ma.createdAt !== mb.createdAt ||
        ma.model !== mb.model ||
        ma.runtimeId !== mb.runtimeId
      ) {
        return false
      }
    }
    if (!areBlockArraysEquivalent(a.workBlocks, b.workBlocks)) return false
    if (!areBlockArraysEquivalent(a.finalReplyBlocks, b.finalReplyBlocks)) return false
    if (!areBlockArraysEquivalent(a.trailingBlocks, b.trailingBlocks)) return false
    return true
  }
  return false
}

/**
 * Reuses prior `ConversationEntry` object references when an entry is unchanged across
 * message appends/refreshes so `React.memo(TurnViewInner)` skips re-rendering historical turns.
 */
export function stabilizeConversationEntries(
  prev: readonly ConversationEntry[],
  next: ConversationEntry[]
): ConversationEntry[] {
  if (prev.length === 0) return next
  const prevById = new Map<string, ConversationEntry>()
  for (let i = 0; i < prev.length; i += 1) {
    prevById.set(prev[i].id, prev[i])
  }
  let allSame = prev.length === next.length
  const out = new Array<ConversationEntry>(next.length)
  for (let i = 0; i < next.length; i += 1) {
    const candidate = next[i]
    const existing = prevById.get(candidate.id)
    if (existing && areConversationEntriesEquivalent(existing, candidate)) {
      out[i] = existing
      if (existing !== prev[i]) allSame = false
    } else {
      out[i] = candidate
      allSame = false
    }
  }
  return allSame ? (prev as ConversationEntry[]) : out
}

export { areStringArraysEqual }
