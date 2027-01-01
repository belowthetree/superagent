import type { Context } from '@deepseek-ai/cordis'
import type {
  TimelineFetchParams,
  TimelineFetchResult,
} from '@superagent/remote-protocol'
import type {
  AgentEvent,
  AgentSessionMessage,
  AgentSessionMeta,
  AgentToolCallRecord,
} from '@superagent/shared'

export const TOOL_CALL_BUDGET_BYTES = 64 * 1024 // 64 KiB
export const MESSAGE_BUDGET_BYTES = 256 * 1024 // 256 KiB
export const EVENT_BUDGET_BYTES = 256 * 1024 // 256 KiB
export const TIMELINE_FETCH_BUDGET_BYTES = 1024 * 1024 // 1 MiB (safely below Relay 2 MiB frame cap)
export const STREAM_COALESCE_MS = 48
export const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000 // 10 min
const IDEMPOTENCY_MAX_ENTRIES = 1024
const DATA_URL_REDACT_THRESHOLD = 1024
const DEFAULT_TIMELINE_LIMIT = 40
const MAX_TIMELINE_LIMIT = 100

const utf8Encoder = new TextEncoder()
const hasNodeBuffer =
  typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function'

function byteLength(text: string): number {
  return hasNodeBuffer ? Buffer.byteLength(text, 'utf8') : utf8Encoder.encode(text).byteLength
}

function truncateUtf8String(input: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = byteLength(input)
  if (bytes <= maxBytes) return { text: input, truncated: false }
  const removedKb = Math.max(1, Math.round((bytes - maxBytes) / 1024))
  const suffix = `…[truncated ${removedKb} KB]`
  const targetBytes = Math.max(0, maxBytes - byteLength(suffix))
  const encoded = utf8Encoder.encode(input)
  let end = Math.min(encoded.byteLength, targetBytes)
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end -= 1
  const head = new TextDecoder('utf-8', { fatal: false }).decode(encoded.subarray(0, end))
  return { text: `${head}${suffix}`, truncated: true }
}

export function redactLargeDataUrls(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    if (value.length <= DATA_URL_REDACT_THRESHOLD || !value.includes('data:')) {
      return value
    }
    if (value.startsWith('data:')) {
      const kb = Math.max(1, Math.round(byteLength(value) / 1024))
      return `[data-url redacted ${kb} KB]`
    }
    return value.replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=]{1024,}/g, (match) => {
      const kb = Math.max(1, Math.round(byteLength(match) / 1024))
      return `[data-url redacted ${kb} KB]`
    })
  }
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((item) => {
      const out = redactLargeDataUrls(item, seen)
      if (out !== item) changed = true
      return out
    })
    return changed ? next : value
  }
  const src = value as Record<string, unknown>
  let out: Record<string, unknown> | null = null
  const keys = Object.keys(src)
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]
    const v = src[k]
    const next = redactLargeDataUrls(v, seen)
    if (next !== v) {
      if (!out) {
        out = {}
        for (let j = 0; j < i; j += 1) {
          const prevKey = keys[j]
          out[prevKey] = src[prevKey]
        }
      }
      out[k] = next
    } else if (out) {
      out[k] = v
    }
  }
  return out ?? value
}

function jsonByteLength(value: unknown): number {
  try {
    return byteLength(JSON.stringify(value) ?? '')
  } catch {
    return byteLength(String(value))
  }
}

export function trimToolCallForRemote(tc: AgentToolCallRecord): AgentToolCallRecord {
  const sanitized = redactLargeDataUrls(tc) as AgentToolCallRecord
  if (jsonByteLength(sanitized) <= TOOL_CALL_BUDGET_BYTES) {
    return sanitized
  }
  const clone: AgentToolCallRecord = { ...sanitized, truncated: true }
  const fieldBudget = Math.floor(TOOL_CALL_BUDGET_BYTES * 0.25)

  if (clone.result !== undefined) {
    const raw =
      typeof clone.result === 'string'
        ? clone.result
        : (() => {
            try {
              return JSON.stringify(clone.result)
            } catch {
              return String(clone.result)
            }
          })()
    const cut = truncateUtf8String(raw, fieldBudget)
    clone.result = cut.text
  }
  if (clone.detail && jsonByteLength(clone) > TOOL_CALL_BUDGET_BYTES) {
    const detailCopy = { ...clone.detail } as Record<string, unknown>
    for (const key of ['output', 'content', 'unifiedDiff', 'oldString', 'newString']) {
      if (typeof detailCopy[key] === 'string') {
        detailCopy[key] = truncateUtf8String(detailCopy[key] as string, Math.floor(fieldBudget / 2)).text
      }
    }
    clone.detail = detailCopy as AgentToolCallRecord['detail']
  }
  if (jsonByteLength(clone) > TOOL_CALL_BUDGET_BYTES && clone.args !== undefined) {
    const rawArgs =
      typeof clone.args === 'string'
        ? clone.args
        : (() => {
            try {
              return JSON.stringify(clone.args)
            } catch {
              return String(clone.args)
            }
          })()
    clone.args = truncateUtf8String(rawArgs, Math.floor(fieldBudget / 2)).text
  }
  if (jsonByteLength(clone) > TOOL_CALL_BUDGET_BYTES && typeof clone.error === 'string') {
    clone.error = truncateUtf8String(clone.error, 4096).text
  }
  if (jsonByteLength(clone) > TOOL_CALL_BUDGET_BYTES) {
    const origBytes = jsonByteLength(sanitized)
    const kb = Math.max(1, Math.round(origBytes / 1024))
    return {
      id: sanitized.id,
      name: sanitized.name,
      source: sanitized.source,
      risk: sanitized.risk,
      ...(sanitized.kind ? { kind: sanitized.kind } : {}),
      ...(sanitized.title ? { title: truncateUtf8String(sanitized.title, 512).text } : {}),
      ...(sanitized.summary ? { summary: truncateUtf8String(sanitized.summary, 1024).text } : {}),
      args: `…[truncated ${kb} KB]`,
      status: sanitized.status,
      result: `…[truncated ${kb} KB]`,
      truncated: true,
    }
  }
  return clone
}

function isTimelineVisibleMessage(msg: AgentSessionMessage): boolean {
  return !(
    msg.role === 'tool' ||
    (msg.role === 'system' && msg.kind !== 'summary' && msg.kind !== 'error')
  )
}

function slimToolCallSummaryForRemote(tc: AgentToolCallRecord): AgentToolCallRecord {
  const title =
    typeof tc.title === 'string' && tc.title.length > 0
      ? truncateUtf8String(tc.title, 256).text
      : undefined
  const summary =
    typeof tc.summary === 'string' && tc.summary.length > 0
      ? truncateUtf8String(tc.summary, 512).text
      : undefined
  const error =
    typeof tc.error === 'string' && tc.error.length > 0
      ? truncateUtf8String(tc.error, 1024).text
      : undefined
  return {
    id: tc.id,
    name: tc.name,
    source: tc.source,
    risk: tc.risk,
    ...(tc.kind ? { kind: tc.kind } : {}),
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    args: {},
    status: tc.status,
    ...(error ? { error } : {}),
    ...(tc.durationMs !== undefined ? { durationMs: tc.durationMs } : {}),
    truncated: true,
  }
}

function findTrailingFinalTextIndices(blocks: NonNullable<AgentSessionMessage['blocks']>): Set<number> {
  const keep = new Set<number>()
  let lastTextIdx = -1
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i]
    if (b?.kind === 'text' && typeof b.text === 'string' && b.text.trim().length > 0) {
      lastTextIdx = i
      break
    }
  }
  for (let i = lastTextIdx; i >= 0; i -= 1) {
    const b = blocks[i]
    if (b?.kind === 'text' && typeof b.text === 'string' && b.text.trim().length > 0) {
      keep.add(i)
    } else {
      break
    }
  }
  return keep
}

function isActiveToolStatus(status: AgentToolCallRecord['status'] | undefined): boolean {
  return status === 'running' || status === 'pending' || status === 'waiting-approval'
}

export function trimMessageForRemote(msg: AgentSessionMessage): AgentSessionMessage {
  const redacted = redactLargeDataUrls(msg) as AgentSessionMessage
  const hasBlocks = Array.isArray(redacted.blocks) && redacted.blocks.length > 0
  const trimmed: AgentSessionMessage = {
    ...redacted,
    ...(hasBlocks
      ? {
          blocks: redacted.blocks!.map((b) =>
            b && b.kind === 'tool-call' && b.toolCall
              ? { kind: 'tool-call' as const, toolCall: trimToolCallForRemote(b.toolCall) }
              : b
          ),
        }
      : Array.isArray(redacted.toolCalls)
        ? { toolCalls: redacted.toolCalls.map((tc) => trimToolCallForRemote(tc)) }
        : {}),
  }
  // When blocks are populated, buildConversationTurns reads blocks exclusively; drop redundant toolCalls copy.
  if (hasBlocks) {
    delete trimmed.toolCalls
  }

  if (jsonByteLength(trimmed) <= MESSAGE_BUDGET_BYTES) {
    return trimmed
  }

  const origBytes = jsonByteLength(trimmed)
  const kb = Math.max(1, Math.round(origBytes / 1024))
  const textBudget = Math.floor(MESSAGE_BUDGET_BYTES * 0.4)
  if (typeof trimmed.content === 'string') {
    trimmed.content = truncateUtf8String(trimmed.content, textBudget).text
  }
  if (typeof trimmed.reasoning === 'string') {
    trimmed.reasoning = truncateUtf8String(trimmed.reasoning, Math.floor(textBudget / 2)).text
  }
  if (Array.isArray(trimmed.blocks)) {
    const finalTextIndices = findTrailingFinalTextIndices(trimmed.blocks)
    trimmed.blocks = trimmed.blocks.map((b, idx) => {
      if (!b || typeof b !== 'object') return b
      if (b.kind === 'text' && typeof b.text === 'string') {
        const cap = finalTextIndices.has(idx) ? 64 * 1024 : 16 * 1024
        return { ...b, text: truncateUtf8String(b.text, cap).text }
      }
      if (b.kind === 'thought' && typeof b.text === 'string') {
        return { ...b, text: truncateUtf8String(b.text, 8 * 1024).text }
      }
      return b
    })
  }

  // Pass 2: slim bulky non-active tool calls while preserving ALL text blocks.
  if (jsonByteLength(trimmed) > MESSAGE_BUDGET_BYTES && Array.isArray(trimmed.blocks)) {
    trimmed.blocks = trimmed.blocks.map((b) =>
      b && b.kind === 'tool-call' && b.toolCall && !isActiveToolStatus(b.toolCall.status)
        ? { kind: 'tool-call' as const, toolCall: slimToolCallSummaryForRemote(b.toolCall) }
        : b
    )
  } else if (jsonByteLength(trimmed) > MESSAGE_BUDGET_BYTES && Array.isArray(trimmed.toolCalls)) {
    trimmed.toolCalls = trimmed.toolCalls.map((tc) =>
      !isActiveToolStatus(tc.status) ? slimToolCallSummaryForRemote(tc) : tc
    )
  }

  // Pass 3: keep trailing final text reply + up to 8 slimmed tool-call blocks so assistant replies never vanish.
  if (jsonByteLength(trimmed) > MESSAGE_BUDGET_BYTES) {
    const contentHead = truncateUtf8String(
      typeof trimmed.content === 'string' ? trimmed.content : '',
      16 * 1024
    ).text
    trimmed.content = `${contentHead}\n…[truncated ${kb} KB]`
    delete trimmed.reasoning

    if (Array.isArray(trimmed.blocks)) {
      const finalTextIndices = findTrailingFinalTextIndices(trimmed.blocks)
      const finalTexts = trimmed.blocks
        .filter((b, idx): b is Extract<NonNullable<AgentSessionMessage['blocks']>[number], { kind: 'text' }> =>
          finalTextIndices.has(idx) && b?.kind === 'text' && typeof b.text === 'string'
        )
        .map((b) => ({ ...b, text: truncateUtf8String(b.text, 64 * 1024).text }))
      const slimTools = trimmed.blocks
        .filter(
          (b): b is Extract<NonNullable<AgentSessionMessage['blocks']>[number], { kind: 'tool-call' }> =>
            b?.kind === 'tool-call' && Boolean(b.toolCall)
        )
        .slice(0, 8)
        .map((b) => ({
          kind: 'tool-call' as const,
          toolCall: slimToolCallSummaryForRemote(b.toolCall),
        }))

      const preservedTexts =
        finalTexts.length > 0
          ? finalTexts
          : contentHead.trim().length > 0
            ? [{ kind: 'text' as const, id: `${trimmed.id}-tx`, text: contentHead }]
            : []

      let keptTools = slimTools
      trimmed.blocks = [...keptTools, ...preservedTexts]
      while (jsonByteLength(trimmed) > MESSAGE_BUDGET_BYTES && keptTools.length > 0) {
        keptTools = keptTools.slice(0, keptTools.length - 1)
        trimmed.blocks = [...keptTools, ...preservedTexts]
      }
      if (jsonByteLength(trimmed) > MESSAGE_BUDGET_BYTES && preservedTexts.length > 0) {
        const lastIdx = preservedTexts.length - 1
        trimmed.blocks = [
          {
            ...preservedTexts[lastIdx],
            text: truncateUtf8String(preservedTexts[lastIdx].text, 32 * 1024).text,
          },
        ]
      }
      if (jsonByteLength(trimmed) > MESSAGE_BUDGET_BYTES) {
        trimmed.content = `…[truncated ${kb} KB]`
        trimmed.blocks = preservedTexts.length > 0
          ? [
              {
                ...preservedTexts[preservedTexts.length - 1],
                text: truncateUtf8String(preservedTexts[preservedTexts.length - 1].text, 16 * 1024).text,
              },
            ]
          : []
      }
    }

    if (Array.isArray(trimmed.toolCalls)) {
      trimmed.toolCalls = trimmed.toolCalls.slice(0, 2).map(slimToolCallSummaryForRemote)
    }
  }
  return trimmed
}

export function fitTimelineMessagesToBudget(
  messages: AgentSessionMessage[],
  hasOlder: boolean,
  maxBytes = TIMELINE_FETCH_BUDGET_BYTES
): {
  messages: AgentSessionMessage[]
  hasOlder: boolean
  nextBeforeMessageId: string | null
} {
  if (messages.length === 0) {
    return { messages: [], hasOlder, nextBeforeMessageId: null }
  }
  const kept: AgentSessionMessage[] = []
  let totalBytes = 2 // JSON array brackets
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    const cost = jsonByteLength(msg) + (kept.length > 0 ? 1 : 0)
    if (kept.length > 0 && totalBytes + cost > maxBytes) {
      break
    }
    kept.push(msg)
    totalBytes += cost
  }
  kept.reverse()
  const droppedAny = kept.length < messages.length
  const nextHasOlder = hasOlder || droppedAny
  return {
    messages: kept,
    hasOlder: nextHasOlder,
    nextBeforeMessageId: nextHasOlder && kept.length > 0 ? kept[0].id : null,
  }
}

function safeSerializeValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

/**
 * Sanitizes and trims real-time `agent:event` payloads before fan-out over remote/relay links.
 * Guarantees every event stays well below the 2 MiB relay single-frame hard cap.
 */
export function trimAgentEventForRemote(ev: AgentEvent): AgentEvent {
  let out = redactLargeDataUrls(ev) as AgentEvent

  switch (out.type) {
    case 'run-start': {
      if (out.userMessage) {
        let userMsg = trimMessageForRemote(out.userMessage)
        const maxContent = Math.floor(EVENT_BUDGET_BYTES * 0.5)
        if (
          byteLength(userMsg.content) > maxContent ||
          jsonByteLength({ ...out, userMessage: userMsg }) > EVENT_BUDGET_BYTES
        ) {
          userMsg = {
            ...userMsg,
            content: truncateUtf8String(userMsg.content, maxContent).text,
          }
        }
        out = { ...out, userMessage: userMsg }
      }
      break
    }
    case 'tool-call':
      out = { ...out, toolCall: trimToolCallForRemote(out.toolCall) }
      break
    case 'tool-result': {
      if (jsonByteLength(out) > TOOL_CALL_BUDGET_BYTES) {
        const fieldBudget = Math.floor(TOOL_CALL_BUDGET_BYTES * 0.25)
        const clone: Extract<AgentEvent, { type: 'tool-result' }> = {
          ...out,
          truncated: true,
        }
        if (clone.result !== undefined) {
          clone.result = truncateUtf8String(safeSerializeValue(clone.result), fieldBudget).text
        }
        if (clone.detail && jsonByteLength(clone) > TOOL_CALL_BUDGET_BYTES) {
          const detailCopy = { ...clone.detail } as Record<string, unknown>
          const detailFieldBudget = Math.floor(TOOL_CALL_BUDGET_BYTES * 0.125)
          for (const key of ['output', 'content', 'unifiedDiff', 'oldString', 'newString']) {
            if (typeof detailCopy[key] === 'string') {
              detailCopy[key] = truncateUtf8String(detailCopy[key] as string, detailFieldBudget).text
            }
          }
          clone.detail = detailCopy as typeof clone.detail
        }
        if (typeof clone.error === 'string' && jsonByteLength(clone) > TOOL_CALL_BUDGET_BYTES) {
          clone.error = truncateUtf8String(clone.error, 4096).text
        }
        if (jsonByteLength(clone) > TOOL_CALL_BUDGET_BYTES) {
          const kb = Math.max(1, Math.round(jsonByteLength(out) / 1024))
          delete clone.detail
          clone.result = `…[truncated ${kb} KB]`
          if (typeof clone.error === 'string') {
            clone.error = truncateUtf8String(clone.error, 2048).text
          }
        }
        out = clone
      }
      break
    }
    case 'run-done': {
      const maxText = Math.floor(EVENT_BUDGET_BYTES * 0.5)
      if (byteLength(out.finalText) > maxText || jsonByteLength(out) > EVENT_BUDGET_BYTES) {
        out = { ...out, finalText: truncateUtf8String(out.finalText, maxText).text }
      }
      break
    }
    case 'run-error': {
      if (byteLength(out.error) > 16 * 1024) {
        out = { ...out, error: truncateUtf8String(out.error, 16 * 1024).text }
      }
      break
    }
    case 'text-delta':
    case 'reasoning-delta': {
      const maxDelta = Math.floor(EVENT_BUDGET_BYTES * 0.5)
      if (byteLength(out.delta) > maxDelta || jsonByteLength(out) > EVENT_BUDGET_BYTES) {
        out = { ...out, delta: truncateUtf8String(out.delta, maxDelta).text }
      }
      break
    }
    case 'tool-progress': {
      if (byteLength(out.message) > 8 * 1024) {
        out = { ...out, message: truncateUtf8String(out.message, 8 * 1024).text }
      }
      break
    }
    case 'approval-required': {
      if (jsonByteLength(out) > TOOL_CALL_BUDGET_BYTES) {
        out = {
          ...out,
          approval: {
            ...out.approval,
            summary: truncateUtf8String(out.approval.summary, 4096).text,
            args: truncateUtf8String(safeSerializeValue(out.approval.args), 16 * 1024).text,
          },
        }
      }
      break
    }
    default:
      break
  }

  // Final hard safety cap ensuring no unexpected event exceeds EVENT_BUDGET_BYTES.
  if (jsonByteLength(out) > EVENT_BUDGET_BYTES) {
    const kb = Math.max(1, Math.round(jsonByteLength(out) / 1024))
    if (out.type === 'tool-result') {
      return {
        type: 'tool-result',
        sessionId: out.sessionId,
        runId: out.runId,
        step: out.step,
        toolCallId: out.toolCallId,
        toolName: out.toolName,
        ok: out.ok,
        result: `…[truncated ${kb} KB]`,
        ...(out.error ? { error: truncateUtf8String(out.error, 1024).text } : {}),
        truncated: true,
        durationMs: out.durationMs,
        ts: out.ts,
      }
    }
    if (out.type === 'tool-call') {
      return {
        ...out,
        toolCall: {
          id: out.toolCall.id,
          name: out.toolCall.name,
          source: out.toolCall.source,
          risk: out.toolCall.risk,
          status: out.toolCall.status,
          args: `…[truncated ${kb} KB]`,
          result: `…[truncated ${kb} KB]`,
          truncated: true,
        },
      }
    }
    if (out.type === 'run-start') {
      return {
        type: 'run-start',
        sessionId: out.sessionId,
        runId: out.runId,
        runtimeId: out.runtimeId,
        ...(out.userMessage
          ? {
              userMessage: {
                id: out.userMessage.id,
                role: out.userMessage.role,
                content: truncateUtf8String(out.userMessage.content ?? '', 64 * 1024).text,
                createdAt: out.userMessage.createdAt,
                ...(out.userMessage.runtimeId ? { runtimeId: out.userMessage.runtimeId } : {}),
                ...(out.userMessage.attachments
                  ? { attachments: out.userMessage.attachments.slice(0, 8) }
                  : {}),
              },
            }
          : {}),
        ts: out.ts,
      }
    }
    if (out.type === 'run-done') {
      return { ...out, finalText: truncateUtf8String(out.finalText, 64 * 1024).text }
    }
    if (out.type === 'text-delta' || out.type === 'reasoning-delta') {
      return { ...out, delta: truncateUtf8String(out.delta, 64 * 1024).text }
    }
    if (out.type === 'approval-required') {
      return {
        ...out,
        approval: {
          ...out.approval,
          summary: truncateUtf8String(out.approval.summary, 1024).text,
          args: `…[truncated ${kb} KB]`,
        },
      }
    }
    return {
      type: 'tool-progress',
      sessionId: out.sessionId,
      runId: 'runId' in out && typeof out.runId === 'string' ? out.runId : '',
      toolCallId: '',
      toolName: out.type,
      message: `…[truncated ${kb} KB]`,
      ts: out.ts,
    }
  }

  return out
}

interface IdempotencyEntry<T> {
  promise: Promise<T>
  createdAt: number
}

export class IdempotencyCache<T> {
  private readonly map = new Map<string, IdempotencyEntry<T>>()

  constructor(
    private readonly ttlMs = IDEMPOTENCY_TTL_MS,
    private readonly maxEntries = IDEMPOTENCY_MAX_ENTRIES,
    private readonly now: () => number = Date.now
  ) {}

  run(
    key: string,
    factory: () => Promise<T>
  ): { deduplicated: boolean; promise: Promise<T> } {
    this.prune()
    const existing = this.map.get(key)
    if (existing) {
      // Refresh LRU position.
      this.map.delete(key)
      this.map.set(key, existing)
      return { deduplicated: true, promise: existing.promise }
    }

    const promise = factory().catch((err) => {
      if (this.map.get(key)?.promise === promise) {
        this.map.delete(key)
      }
      throw err
    })
    this.map.set(key, { promise, createdAt: this.now() })
    this.evictOverflow()
    return { deduplicated: false, promise }
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs
    for (const [k, entry] of this.map.entries()) {
      if (entry.createdAt <= cutoff) {
        this.map.delete(k)
      }
    }
  }

  private evictOverflow(): void {
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      this.map.delete(oldestKey)
    }
  }

  clear(): void {
    this.map.clear()
  }
}

interface BufferedDelta {
  sessionId: string
  runId: string
  type: 'text-delta' | 'reasoning-delta'
  delta: string
  ts: number
}

export class StreamEventCoalescer {
  private readonly buffers = new Map<string, BufferedDelta>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly emit: (event: AgentEvent) => void,
    private readonly delayMs = STREAM_COALESCE_MS
  ) {}

  push(event: AgentEvent): void {
    if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
      const key = `${event.sessionId}\0${event.runId}\0${event.type}`
      const existing = this.buffers.get(key)
      if (existing) {
        existing.delta += event.delta
        existing.ts = event.ts
      } else {
        this.buffers.set(key, {
          sessionId: event.sessionId,
          runId: event.runId,
          type: event.type,
          delta: event.delta,
          ts: event.ts,
        })
      }
      this.schedule()
      return
    }

    // Preserve causal order: flush pending text/reasoning deltas for this session BEFORE lifecycle events.
    this.flushSession(event.sessionId)
    this.emit(event)
  }

  flushSession(sessionId: string): void {
    const prefix = `${sessionId}\0`
    const toFlush: BufferedDelta[] = []
    for (const [key, item] of this.buffers.entries()) {
      if (key.startsWith(prefix)) {
        toFlush.push(item)
        this.buffers.delete(key)
      }
    }
    for (const item of toFlush) {
      this.emit({
        type: item.type,
        sessionId: item.sessionId,
        runId: item.runId,
        delta: item.delta,
        ts: item.ts,
      })
    }
    if (this.buffers.size === 0 && this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  flushAll(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.buffers.size === 0) return
    const items = Array.from(this.buffers.values())
    this.buffers.clear()
    for (const item of items) {
      this.emit({
        type: item.type,
        sessionId: item.sessionId,
        runId: item.runId,
        delta: item.delta,
        ts: item.ts,
      })
    }
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.buffers.clear()
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flushAll()
    }, this.delayMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }
}

const TRIM_CACHE_MAX_ENTRIES = 256

function buildToolCallSignature(tc: AgentToolCallRecord | undefined): string {
  if (!tc || typeof tc !== 'object') return ''
  const resLen =
    typeof tc.result === 'string' ? tc.result.length : tc.result !== undefined ? -1 : 0
  const argsLen = typeof tc.args === 'string' ? tc.args.length : tc.args !== undefined ? -1 : 0
  const errLen = typeof tc.error === 'string' ? tc.error.length : 0
  return `${tc.id ?? ''}:${tc.status ?? ''}:${argsLen}:${resLen}:${errLen}:${tc.detail ? 1 : 0}`
}

function buildMessageTrimCacheKey(sessionId: string, msg: AgentSessionMessage): string {
  const contentLen = typeof msg.content === 'string' ? msg.content.length : -1
  const reasoningLen = typeof msg.reasoning === 'string' ? msg.reasoning.length : 0
  const tcSig = Array.isArray(msg.toolCalls) ? msg.toolCalls.map(buildToolCallSignature).join(',') : ''
  const blkSig = Array.isArray(msg.blocks)
    ? msg.blocks
        .map((b) => {
          if (!b || typeof b !== 'object') return ''
          if (b.kind === 'tool-call') return `T(${buildToolCallSignature(b.toolCall)})`
          const len = typeof b.text === 'string' ? b.text.length : -1
          return `${typeof b.kind === 'string' ? b.kind[0] : '?'}:${len}`
        })
        .join(',')
    : ''
  const attLen = Array.isArray(msg.attachments) ? msg.attachments.length : 0
  return `${sessionId}\0${msg.id}\0${msg.createdAt}\0${contentLen}\0${reasoningLen}\0${attLen}\0${tcSig}\0${blkSig}`
}

export class TimelineProjector {
  private readonly sessionEventSeqs = new Map<string, number>()
  private readonly trimCache = new Map<string, AgentSessionMessage>()

  bumpSeq(sessionId: string): number {
    const next = (this.sessionEventSeqs.get(sessionId) ?? 0) + 1
    this.sessionEventSeqs.set(sessionId, next)
    return next
  }

  getSeq(sessionId: string): number {
    return this.sessionEventSeqs.get(sessionId) ?? 0
  }

  clear(): void {
    this.sessionEventSeqs.clear()
    this.trimCache.clear()
  }

  private trimMessageCached(sessionId: string, msg: AgentSessionMessage): AgentSessionMessage {
    const key = buildMessageTrimCacheKey(sessionId, msg)
    const cached = this.trimCache.get(key)
    if (cached) {
      this.trimCache.delete(key)
      this.trimCache.set(key, cached)
      return cached
    }
    const trimmed = trimMessageForRemote(msg)
    this.trimCache.set(key, trimmed)
    while (this.trimCache.size > TRIM_CACHE_MAX_ENTRIES) {
      const oldest = this.trimCache.keys().next().value
      if (oldest === undefined) break
      this.trimCache.delete(oldest)
    }
    return trimmed
  }

  async fetch(ctx: Context, params: TimelineFetchParams): Promise<TimelineFetchResult> {
    const agent = ctx.agent
    const sessionId = params.sessionId
    const limit = Math.max(1, Math.min(MAX_TIMELINE_LIMIT, Math.floor(params.limit ?? DEFAULT_TIMELINE_LIMIT)))

    const activeRun = agent.getActiveRunSnapshot(sessionId)
    const queue = agent.listSessionQueue(sessionId)
    const pendingApprovals = agent.listPendingApprovals().filter((a) => a.sessionId === sessionId)
    const pendingQuestions = agent.listPendingQuestions().filter((q) => q.sessionId === sessionId)
    const lastEventSeq = this.getSeq(sessionId)

    const cursor = params.cursor
    const cursorEligible = Boolean(
      !params.beforeMessageId &&
        cursor &&
        (cursor.activeRunId ?? null) === (activeRun?.runId ?? null) &&
        (cursor.lastEventSeq === undefined || cursor.lastEventSeq === lastEventSeq)
    )

    if (typeof agent.getSessionTimelineSlice === 'function') {
      const [sliced, usage] = await Promise.all([
        agent.getSessionTimelineSlice(sessionId, {
          beforeMessageId: params.beforeMessageId,
          limit,
          ...(cursorEligible ? { cursorLastMessageId: cursor!.lastMessageId ?? null } : {}),
        }),
        agent.getSessionUsage(sessionId).catch(() => null),
      ])

      if (!sliced) {
        return {
          freshness: 'behind',
          sessionId,
          sessionMeta: null,
          messages: [],
          hasOlder: false,
          nextBeforeMessageId: null,
          latestMessageId: null,
          lastEventSeq,
          activeRun,
          queue,
          pendingApprovals,
          pendingQuestions,
          usage,
        }
      }

      if (sliced.cursorMatched) {
        return {
          freshness: 'current',
          sessionId,
          sessionMeta: sliced.sessionMeta,
          latestMessageId: sliced.latestMessageId,
          lastEventSeq,
          activeRun,
          queue,
          pendingApprovals,
          pendingQuestions,
          usage,
        }
      }

      const trimmedSlice = sliced.messages.map((m) => this.trimMessageCached(sessionId, m))
      const fitted = fitTimelineMessagesToBudget(
        trimmedSlice,
        sliced.hasOlder,
        TIMELINE_FETCH_BUDGET_BYTES
      )
      return {
        freshness: 'behind',
        sessionId,
        sessionMeta: sliced.sessionMeta,
        messages: fitted.messages,
        hasOlder: fitted.hasOlder,
        nextBeforeMessageId: fitted.nextBeforeMessageId,
        latestMessageId: sliced.latestMessageId,
        lastEventSeq,
        activeRun,
        queue,
        pendingApprovals,
        pendingQuestions,
        usage,
      }
    }

    const [detail, usage] = await Promise.all([
      agent.getSession(sessionId),
      agent.getSessionUsage(sessionId).catch(() => null),
    ])

    if (!detail) {
      return {
        freshness: 'behind',
        sessionId,
        sessionMeta: null,
        messages: [],
        hasOlder: false,
        nextBeforeMessageId: null,
        latestMessageId: null,
        lastEventSeq,
        activeRun,
        queue,
        pendingApprovals,
        pendingQuestions,
        usage,
      }
    }

    const { messages: allMessages, approvals: _approvals, ...metaFields } = detail
    const sessionMeta: AgentSessionMeta = metaFields
    const latestMessageId = allMessages.length > 0 ? allMessages[allMessages.length - 1].id : null

    if (cursorEligible && (cursor!.lastMessageId ?? null) === latestMessageId) {
      return {
        freshness: 'current',
        sessionId,
        sessionMeta,
        latestMessageId,
        lastEventSeq,
        activeRun,
        queue,
        pendingApprovals,
        pendingQuestions,
        usage,
      }
    }

    const visibleMessages = allMessages.filter(isTimelineVisibleMessage)
    let endIdx = visibleMessages.length
    if (params.beforeMessageId) {
      const visibleIdx = visibleMessages.findIndex((m) => m.id === params.beforeMessageId)
      if (visibleIdx >= 0) {
        endIdx = visibleIdx
      } else {
        const rawIdx = allMessages.findIndex((m) => m.id === params.beforeMessageId)
        if (rawIdx >= 0) {
          let countBefore = 0
          for (let i = 0; i < rawIdx; i += 1) {
            if (isTimelineVisibleMessage(allMessages[i])) countBefore += 1
          }
          endIdx = countBefore
        }
      }
    }
    const startIdx = Math.max(0, endIdx - limit)
    const slice = visibleMessages.slice(startIdx, endIdx).map((m) => this.trimMessageCached(sessionId, m))
    const fitted = fitTimelineMessagesToBudget(
      slice,
      startIdx > 0,
      TIMELINE_FETCH_BUDGET_BYTES
    )

    return {
      freshness: 'behind',
      sessionId,
      sessionMeta,
      messages: fitted.messages,
      hasOlder: fitted.hasOlder,
      nextBeforeMessageId: fitted.nextBeforeMessageId,
      latestMessageId,
      lastEventSeq,
      activeRun,
      queue,
      pendingApprovals,
      pendingQuestions,
      usage,
    }
  }
}
