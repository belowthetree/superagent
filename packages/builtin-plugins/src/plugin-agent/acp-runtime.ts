import crypto from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import {
  ClientApp,
  PROTOCOL_VERSION,
  ndJsonStream,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk/unstable'
import {
  enrichProviderModeOption,
  expandEnvPlaceholders,
  normalizeQuestionValuesForSubmit,
  type AcpTestResult,
  type AgentApprovalDecision,
  type AgentEvent,
  type AgentExternalRuntimeConfig,
  type AgentQuestionField,
  type AgentQuestionOption,
  type AgentQuestionResponse,
  type AgentResolvedImageAttachment,
  type AgentSessionActionsState,
  type AgentSessionDetail,
  type AgentSlashCommand,
  type AgentToolCallRecord,
  type AgentTurnActionsAvailability,
  type ProviderModeOption,
  type ProviderModelOption,
  type ProviderModelsResponse,
  type ProviderRemainingQuota,
  type QuotaBucketItem,
  type ReasoningOptionItem,
  type ToolCallKind,
  type ToolRiskLevel,
} from '@superagent/shared'
import type {
  ProviderDiscoveryCacheEntry,
  ProviderModeMechanism,
  ProviderReasoningSnapshot,
} from './provider-discovery-cache'
import type {
  AcpHttpMcpServerDeclaration,
  AgentRuntimeAdapter,
} from '@superagent/host-kernel'
import { HOST_MCP_SERVER_NAME } from './loopback-mcp'
import { deriveToolCallMeta } from './conversation-model'
import { buildToolCallDetail, extractPlanSteps } from './tool-detail-parser'

interface AcpToolSnapshot {
  toolCallId: string
  name: string
  title?: string
  kind?: string | null
  locations?: Array<{ path?: string }> | null
  rawInput?: unknown
  rawOutput?: unknown
  content?: unknown
  startedAt: number
}

function riskFromToolKind(kind: ToolCallKind): ToolRiskLevel {
  if (
    kind === 'read' ||
    kind === 'search' ||
    kind === 'fetch' ||
    kind === 'think' ||
    kind === 'todo' ||
    kind === 'plan'
  ) {
    return 'read'
  }
  if (kind === 'delete') return 'dangerous'
  return 'mutate'
}

const OPENCODE_CHILD_UPDATES_CAP = 'opencode/child-session-updates'
const OPENCODE_CHILD_UPDATE_METHOD = 'opencode/session/child_update'
const OPENCODE_CHILD_META_KEY = 'opencode/child-session'
const OPENCODE_RETRY_META_KEY = 'opencode/retry'
const OPENCODE_COMPACTION_META_KEY = 'opencode/compaction'
const OPENCODE_GO_USAGE_DEFAULT_URL = 'https://opencode.ai/zen/go/v1/usage'
const OPENCODE_GO_USAGE_FALLBACK_URL = 'https://opencode.ai/inference/go/v1/usage'
const OPENCODE_QUOTA_TIMEOUT_MS = 10_000
const ACP_BG_TEXT_IDLE_MS = 4_000
const ACP_BG_STEP_IDLE_MS = 60_000
const ACP_CHILD_PROGRESS_THROTTLE_MS = 250
const ACP_CHILD_LAST_TEXT_LIMIT = 8_192

const ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: true,
  elicitation: { form: {} },
  session: { cursors: {}, rewind: {} },
  _meta: { [OPENCODE_CHILD_UPDATES_CAP]: true },
}

export interface AcpSessionCursorRecord {
  cursorId: string
  seq: number
  anchor?: {
    type: string
    messageId?: string
    toolCallId?: string
    position: 'before' | 'after' | string
  }
  canFork: boolean
  canRewind: boolean
  localUserMessageId?: string
}

function maxSeqCursor(
  candidates: readonly AcpSessionCursorRecord[]
): AcpSessionCursorRecord | undefined {
  let best: AcpSessionCursorRecord | undefined
  for (const c of candidates) {
    if (!best || c.seq > best.seq) best = c
  }
  return best
}

export function computeSessionActionsState(opts: {
  session: Pick<AgentSessionDetail, 'id' | 'runtimeId' | 'sessionKind' | 'tabArchived' | 'messages'> | null
  activeAcpSessionId?: string
  supportsFork: boolean
  supportsRewind: boolean
  cursors: readonly AcpSessionCursorRecord[]
}): AgentSessionActionsState {
  const { session, activeAcpSessionId, supportsFork, supportsRewind, cursors } = opts
  if (!session || session.sessionKind === 'router' || session.tabArchived || !activeAcpSessionId) {
    return {
      sessionId: session?.id ?? '',
      runtimeId: session?.runtimeId ?? '',
      supportsFork: false,
      supportsRewind: false,
      turns: {},
    }
  }

  const effectiveSupportsFork = supportsFork || cursors.some((c) => c.canFork)
  const effectiveSupportsRewind = supportsRewind || cursors.some((c) => c.canRewind)
  const turns: Record<string, AgentTurnActionsAvailability> = {}

  const userTurns = session.messages.filter(
    (m) => m.role === 'user' && m.kind !== 'summary' && m.kind !== 'error'
  )

  for (let i = 0; i < userTurns.length; i += 1) {
    const userMsg = userTurns[i]
    const prevUserMsg = i > 0 ? userTurns[i - 1] : undefined
    const nextUserMsg = i + 1 < userTurns.length ? userTurns[i + 1] : undefined

    const forkCursor =
      maxSeqCursor(
        cursors.filter(
          (c) =>
            c.canFork &&
            c.localUserMessageId === userMsg.id &&
            c.anchor?.type === 'agent_message' &&
            c.anchor.position === 'after'
        )
      ) ??
      (nextUserMsg
        ? maxSeqCursor(
            cursors.filter(
              (c) =>
                c.canFork &&
                c.localUserMessageId === nextUserMsg.id &&
                c.anchor?.type === 'user_message' &&
                c.anchor.position === 'before'
            )
          )
        : undefined) ??
      maxSeqCursor(
        cursors.filter(
          (c) =>
            c.canFork &&
            c.localUserMessageId === userMsg.id &&
            c.anchor?.type === 'user_message' &&
            c.anchor.position === 'after'
        )
      )

    const rewindCursor =
      maxSeqCursor(
        cursors.filter(
          (c) =>
            c.canRewind &&
            c.localUserMessageId === userMsg.id &&
            c.anchor?.type === 'user_message' &&
            c.anchor.position === 'before'
        )
      ) ??
      (prevUserMsg
        ? maxSeqCursor(
            cursors.filter(
              (c) =>
                c.canRewind &&
                c.localUserMessageId === prevUserMsg.id &&
                c.anchor?.type === 'agent_message' &&
                c.anchor.position === 'after'
            )
          )
        : undefined)

    const canFork = Boolean(forkCursor) || (supportsFork && i === userTurns.length - 1)
    const canRewind = Boolean(rewindCursor)
    if (canFork || canRewind) {
      turns[userMsg.id] = {
        canFork,
        ...(forkCursor ? { forkCursorId: forkCursor.cursorId } : {}),
        canRewind,
        ...(rewindCursor ? { rewindCursorId: rewindCursor.cursorId } : {}),
      }
    }
  }

  return {
    sessionId: session.id,
    runtimeId: session.runtimeId,
    supportsFork: effectiveSupportsFork,
    supportsRewind: effectiveSupportsRewind,
    turns,
  }
}

export interface OpenCodeChildSessionUpdate {
  rootSessionId: string
  childSessionId: string
  parentSessionId?: string
  depth?: number
  title?: string
  type: 'status' | 'update'
  status?: 'created' | 'running' | 'completed' | 'interrupted' | 'failed'
  error?: unknown
  update?: SessionNotification['update']
}

export interface AcpBackgroundContinuationHandle {
  runId: string
  disallowUnattendedMode?: boolean
  emit: (ev: AgentEvent) => void
  finish: (
    reason: 'idle' | 'yielded' | 'cancelled' | 'error',
    error?: string
  ) => void | Promise<void>
}

interface AcpChildSessionRecord {
  rootSessionId: string
  childSessionId: string
  parentSessionId?: string
  depth?: number
  title?: string
  status: 'created' | 'running' | 'completed' | 'interrupted' | 'failed'
  trackedLifecycle: boolean
  startedAt: number
  emittedRunId?: string
  toolCount: number
  lastText: string
  lastProgressMessage?: string
  lastProgressTs: number
}

type AcpBackgroundActivityKind =
  | 'none'
  | 'child'
  | 'thought'
  | 'tool-start'
  | 'tool-end'
  | 'text'
  | 'info'

interface AcpSessionBackgroundState {
  inFlightParentToolIds: Set<string>
  pendingInteractions: number
  retryScheduled: boolean
  compacting: boolean
  lastActivityKind: AcpBackgroundActivityKind
  lastActivityTs: number
  settleTimer: NodeJS.Timeout | null
  onIdleSettled?: () => void
}

const VALID_CHILD_STATUSES = new Set([
  'created',
  'running',
  'completed',
  'interrupted',
  'failed',
])

export function parseOpenCodeChildSessionUpdate(raw: unknown): OpenCodeChildSessionUpdate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const rootSessionId = typeof rec.rootSessionId === 'string' ? rec.rootSessionId.trim() : ''
  const childSessionId = typeof rec.childSessionId === 'string' ? rec.childSessionId.trim() : ''
  const type = rec.type
  if (!rootSessionId || !childSessionId) return null
  if (type !== 'status' && type !== 'update') return null
  const status =
    typeof rec.status === 'string' && VALID_CHILD_STATUSES.has(rec.status)
      ? (rec.status as OpenCodeChildSessionUpdate['status'])
      : undefined
  const parentSessionId =
    typeof rec.parentSessionId === 'string' && rec.parentSessionId.trim()
      ? rec.parentSessionId.trim()
      : undefined
  const depth = typeof rec.depth === 'number' && Number.isFinite(rec.depth) ? rec.depth : undefined
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined
  const update =
    rec.update && typeof rec.update === 'object' && !Array.isArray(rec.update)
      ? (rec.update as SessionNotification['update'])
      : undefined
  return {
    rootSessionId,
    childSessionId,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(title ? { title } : {}),
    type,
    ...(status ? { status } : {}),
    ...(rec.error !== undefined ? { error: rec.error } : {}),
    ...(update ? { update } : {}),
  }
}

function extractOpenCodeChildMeta(update: unknown): {
  id: string
  parentID?: string
  depth?: number
  title?: string
} | null {
  if (!update || typeof update !== 'object') return null
  const meta = (update as { _meta?: unknown })._meta
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const raw = (meta as Record<string, unknown>)[OPENCODE_CHILD_META_KEY]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = typeof rec.id === 'string' ? rec.id.trim() : ''
  if (!id) return null
  const parentID =
    typeof rec.parentID === 'string' && rec.parentID.trim() ? rec.parentID.trim() : undefined
  const depth = typeof rec.depth === 'number' && Number.isFinite(rec.depth) ? rec.depth : undefined
  const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined
  return {
    id,
    ...(parentID ? { parentID } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(title ? { title } : {}),
  }
}

function formatChildErrorText(error: unknown): string {
  if (typeof error === 'string' && error.trim()) return error.trim()
  if (error && typeof error === 'object') {
    const msg = (error as { message?: unknown }).message
    if (typeof msg === 'string' && msg.trim()) return msg.trim()
  }
  return '子代理执行失败'
}

const ACP_TERMINAL_MAX_OUTPUT_BYTES = 256 * 1024

interface AcpTerminalEntry {
  id: string
  child: ChildProcessWithoutNullStreams | ReturnType<typeof spawn>
  output: string
  truncated: boolean
  outputByteLimit: number
  running: boolean
  exitStatus: { exitCode?: number | null; signal?: string | null } | null
  waitForExit: Promise<{ exitCode?: number | null; signal?: string | null }>
}

function killProcessTree(pid: number | undefined, proc: { kill: () => boolean }): void {
  if (process.platform === 'win32' && pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => undefined)
    } catch {
      // 忽略进程树终止失败
    }
    return
  }
  try {
    proc.kill()
  } catch {
    // 忽略进程已退出的情况
  }
}

function appendTerminalChunk(entry: AcpTerminalEntry, text: string): void {
  if (!text) return
  entry.output += text
  const byteLen = Buffer.byteLength(entry.output, 'utf8')
  if (byteLen > entry.outputByteLimit) {
    entry.truncated = true
    const buf = Buffer.from(entry.output, 'utf8')
    let start = Math.max(0, buf.byteLength - entry.outputByteLimit)
    while (start < buf.byteLength && (buf[start] & 0xc0) === 0x80) start += 1
    entry.output = buf.subarray(start).toString('utf8')
  }
}

const OTHER_SUFFIX_TEXT_RE =
  /\s*(?:\(\s*(?:other|custom|其他|其它|自定义)\s*\)|（\s*(?:other|custom|其他|其它|自定义)\s*）|[-–—:]\s*(?:other|custom|其他|其它|自定义))$/i
const OTHER_SEPARATOR_KEY_RE = /^(.*?)(?:[_.:-]+|\s+)(?:other|custom)$/i
const OTHER_CAMEL_KEY_RE = /^(.+?)(?:Other|Custom)$/
const INDEXED_OTHER_KEY_RE = /^(?:other|custom)[_-]?(\d+)$/i
const INDEXED_QUESTION_KEY_RE = /^(?:q|question|field|answer|item)[_-]?(\d+)$/i
const GENERIC_OTHER_KEY_RE = /^(?:other|custom|other[_-]?(?:text|input|answer|value))$/i
const GENERIC_OTHER_LABEL_RE = /^(?:other|custom|其他|其它|自定义)$/i
const EXPLICIT_OTHER_OPTION_RE = /^(?:other|其他|其它)$/i

function extractOtherBaseKey(key: string): string | null {
  const trimmed = key.trim()
  if (!trimmed) return null
  if (OTHER_SUFFIX_TEXT_RE.test(trimmed)) {
    const base = trimmed.replace(OTHER_SUFFIX_TEXT_RE, '').trim()
    return base.length > 0 ? base : null
  }
  const sepMatch = OTHER_SEPARATOR_KEY_RE.exec(trimmed)
  if (sepMatch) {
    const base = sepMatch[1].trim()
    return base.length > 0 ? base : null
  }
  const camelMatch = OTHER_CAMEL_KEY_RE.exec(trimmed)
  if (camelMatch) {
    const base = camelMatch[1].trim()
    return base.length > 0 ? base : null
  }
  return null
}

function pickNearestEligibleIndex(indices: number[], candIdx: number): number {
  let bestPreceding = -1
  let bestFollowing = -1
  for (const idx of indices) {
    if (idx < candIdx && idx > bestPreceding) {
      bestPreceding = idx
    } else if (idx > candIdx && (bestFollowing === -1 || idx < bestFollowing)) {
      bestFollowing = idx
    }
  }
  return bestPreceding !== -1 ? bestPreceding : bestFollowing
}

interface ElicitationSchemaLike {
  type?: string
  title?: string
  description?: string
  enum?: unknown[]
  enumNames?: unknown[]
  oneOf?: Array<{ const?: unknown; title?: string; description?: string }>
  anyOf?: Array<{ const?: unknown; title?: string; description?: string }>
  items?: ElicitationSchemaLike
  minItems?: number
  maxItems?: number
  default?: unknown
}

function extractSchemaOptions(
  schema: ElicitationSchemaLike | undefined
): AgentQuestionOption[] | undefined {
  if (!schema || typeof schema !== 'object') return undefined
  const titled = Array.isArray(schema.oneOf) && schema.oneOf.length > 0
    ? schema.oneOf
    : Array.isArray(schema.anyOf) && schema.anyOf.length > 0
      ? schema.anyOf
      : null
  if (titled) {
    const out = titled
      .filter((o) => typeof o?.const === 'string' || typeof o?.const === 'number')
      .map((o) => {
        const value = String(o.const)
        const title = typeof o?.title === 'string' && o.title.trim() ? o.title.trim() : value
        const description =
          typeof o?.description === 'string' && o.description.trim()
            ? o.description.trim()
            : undefined
        return {
          value,
          label: title,
          ...(description ? { description } : {}),
        }
      })
    return out.length > 0 ? out : undefined
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : null
    const out = schema.enum
      .filter((v) => v !== null && v !== undefined)
      .map((v, idx) => {
        const value = String(v)
        const rawLabel = enumNames?.[idx]
        const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : value
        return { value, label }
      })
    return out.length > 0 ? out : undefined
  }
  return undefined
}

export function parseElicitationFields(req: CreateElicitationRequest): AgentQuestionField[] {
  const rawFields: AgentQuestionField[] = []
  const raw = req as { requestedSchema?: { properties?: Record<string, unknown>; required?: unknown } }
  const props = raw.requestedSchema?.properties
  const requiredSet = new Set<string>(
    Array.isArray(raw.requestedSchema?.required)
      ? raw.requestedSchema.required.filter((k): k is string => typeof k === 'string')
      : []
  )
  if (!props || typeof props !== 'object') return rawFields
  for (const [key, specRaw] of Object.entries(props)) {
    if (!specRaw || typeof specRaw !== 'object') continue
    const spec = specRaw as ElicitationSchemaLike
    let type: AgentQuestionField['type'] = 'string'
    let options: AgentQuestionField['options']
    let minItems: number | undefined
    let maxItems: number | undefined
    let defaultValue: AgentQuestionField['defaultValue']

    if (spec.type === 'array') {
      const itemOptions = extractSchemaOptions(spec.items)
      if (itemOptions && itemOptions.length > 0) {
        type = 'multiselect'
        options = itemOptions
      }
      if (typeof spec.minItems === 'number' && Number.isFinite(spec.minItems) && spec.minItems >= 0) {
        minItems = spec.minItems
      }
      if (typeof spec.maxItems === 'number' && Number.isFinite(spec.maxItems) && spec.maxItems >= 0) {
        maxItems = spec.maxItems
      }
      if (Array.isArray(spec.default)) {
        defaultValue = spec.default.filter((v): v is string => typeof v === 'string')
      }
    } else {
      const extractedOptions = extractSchemaOptions(spec)
      if (extractedOptions && extractedOptions.length > 0) {
        type = 'select'
        options = extractedOptions
      } else if (spec.type === 'boolean') {
        type = 'boolean'
      } else if (spec.type === 'number' || spec.type === 'integer') {
        type = 'number'
      }
      defaultValue =
        typeof spec.default === 'string' ||
        typeof spec.default === 'number' ||
        typeof spec.default === 'boolean'
          ? spec.default
          : undefined
    }

    rawFields.push({
      key,
      label: spec.title || key,
      ...(spec.description ? { description: spec.description } : {}),
      type,
      required: requiredSet.has(key),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(options ? { options } : {}),
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
    })
  }

  const selectIndices: number[] = []
  for (let i = 0; i < rawFields.length; i += 1) {
    const f = rawFields[i]
    if (
      (f.type === 'select' || f.type === 'multiselect') &&
      Array.isArray(f.options) &&
      f.options.length > 0
    ) {
      selectIndices.push(i)
    }
  }
  const mergedIndices = new Set<number>()

  const isEligibleParent = (idx: number): boolean => {
    const sel = rawFields[idx]
    return (
      (sel.type === 'select' || sel.type === 'multiselect') &&
      Array.isArray(sel.options) &&
      sel.options.length > 0 &&
      !sel.allowOther
    )
  }

  for (let candIdx = 0; candIdx < rawFields.length; candIdx += 1) {
    const cand = rawFields[candIdx]
    if (cand.type !== 'string' || cand.required) continue

    let matchedParentIdx = -1

    // 1. Key match (suffix or indexed key pair)
    const baseKey = extractOtherBaseKey(cand.key)
    if (baseKey) {
      const keyMatches = selectIndices.filter(
        (selIdx) => isEligibleParent(selIdx) && rawFields[selIdx].key === baseKey
      )
      if (keyMatches.length > 0) {
        matchedParentIdx = pickNearestEligibleIndex(keyMatches, candIdx)
      }
    }
    if (matchedParentIdx === -1) {
      const indexedOther = INDEXED_OTHER_KEY_RE.exec(cand.key.trim())
      if (indexedOther) {
        const idxNum = indexedOther[1]
        const indexedMatches = selectIndices.filter((selIdx) => {
          if (!isEligibleParent(selIdx)) return false
          const qMatch = INDEXED_QUESTION_KEY_RE.exec(rawFields[selIdx].key.trim())
          return Boolean(qMatch && qMatch[1] === idxNum)
        })
        if (indexedMatches.length > 0) {
          matchedParentIdx = pickNearestEligibleIndex(indexedMatches, candIdx)
        }
      }
    }

    // 2. Label / title base match
    if (matchedParentIdx === -1) {
      const trimmedLabel = cand.label.trim()
      if (OTHER_SUFFIX_TEXT_RE.test(trimmedLabel)) {
        const baseLabel = trimmedLabel.replace(OTHER_SUFFIX_TEXT_RE, '').trim()
        if (baseLabel.length > 0) {
          const labelMatches = selectIndices.filter((selIdx) => {
            if (!isEligibleParent(selIdx)) return false
            const sel = rawFields[selIdx]
            return (
              sel.label.trim() === baseLabel ||
              sel.header?.trim() === baseLabel ||
              sel.key === baseLabel
            )
          })
          if (labelMatches.length > 0) {
            matchedParentIdx = pickNearestEligibleIndex(labelMatches, candIdx)
          }
        }
      }
    }

    // 3. Single-select generic adjacency fallback
    if (
      matchedParentIdx === -1 &&
      selectIndices.length === 1 &&
      candIdx === selectIndices[0] + 1 &&
      isEligibleParent(selectIndices[0]) &&
      (GENERIC_OTHER_KEY_RE.test(cand.key.trim()) ||
        GENERIC_OTHER_LABEL_RE.test(cand.label.trim()))
    ) {
      matchedParentIdx = selectIndices[0]
    }

    if (matchedParentIdx === -1) continue

    const sel = rawFields[matchedParentIdx]
    sel.allowOther = true
    sel.otherKey = cand.key

    const candDesc = cand.description?.trim()
    if (candDesc && candDesc !== sel.description?.trim()) {
      sel.otherPlaceholder = candDesc
    }
    if (
      sel.defaultValue === undefined &&
      typeof cand.defaultValue === 'string' &&
      cand.defaultValue.trim().length > 0
    ) {
      sel.defaultValue =
        sel.type === 'multiselect' ? [cand.defaultValue.trim()] : cand.defaultValue.trim()
    }
    if (sel.options && sel.options.length > 1) {
      const existingOtherIdx = sel.options.findIndex(
        (opt) =>
          EXPLICIT_OTHER_OPTION_RE.test(opt.value.trim()) ||
          EXPLICIT_OTHER_OPTION_RE.test(opt.label.trim())
      )
      if (existingOtherIdx !== -1) {
        const [removed] = sel.options.splice(existingOtherIdx, 1)
        sel.otherOptionValue = removed.value
        sel.otherLabel = removed.label
        if (!sel.otherPlaceholder && removed.description) {
          sel.otherPlaceholder = removed.description
        }
      }
    }

    mergedIndices.add(candIdx)
  }

  return rawFields.filter((_f, idx) => !mergedIndices.has(idx))
}

function isEmptyRecord(val: unknown): boolean {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    Object.keys(val as Record<string, unknown>).length === 0
  )
}

export interface AcpConnectionLike {
  readonly pid?: number
  request<T = unknown>(method: string, params: unknown): Promise<T>
  notify(method: string, params: unknown): Promise<void>
  close(): void
  getStderrTail?(): string
  getTerminalOutput?(terminalId: string): { output: string; exitCode?: number | null } | undefined
  onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
}

export interface AcpHandlers {
  onSessionUpdate: (notification: SessionNotification) => void
  onChildSessionUpdate?: (notification: OpenCodeChildSessionUpdate) => void
  onPermissionRequest: (req: RequestPermissionRequest) => Promise<RequestPermissionResponse>
  onElicitationRequest?: (req: CreateElicitationRequest) => Promise<CreateElicitationResponse>
}

export type AcpConnectionFactory = (
  runtimeId: string,
  config: AgentExternalRuntimeConfig,
  handlers: AcpHandlers
) => Promise<AcpConnectionLike>

export type AcpPermissionBridge = (params: {
  runtimeId: string
  sessionId: string
  runId: string
  toolCallId: string
  toolName: string
  args: unknown
  summary: string
}) => Promise<AgentApprovalDecision | 'cancelled'>

export type AcpQuestionBridge = (params: {
  runtimeId: string
  sessionId: string
  runId: string
  message: string
  mode?: 'form' | 'url'
  url?: string
  fields: AgentQuestionField[]
}) => Promise<AgentQuestionResponse>

function extractChunkText(content: unknown): string {
  if (!content || typeof content !== 'object') return ''
  const block = content as { type?: string; text?: string; mimeType?: string }
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'image') return `[图片: ${block.mimeType || 'image'}]`
  return ''
}

function summarizeToolContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const lines: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as {
      type?: string
      content?: { type?: string; text?: string; mimeType?: string }
      path?: string
    }
    if (rec.type === 'content' && rec.content?.type === 'text' && rec.content.text) {
      lines.push(rec.content.text)
    } else if (rec.type === 'content' && rec.content?.type === 'image') {
      lines.push(`[图片: ${rec.content.mimeType || 'image'}]`)
    } else if (rec.type === 'diff' && rec.path) {
      lines.push(`diff: ${rec.path}`)
    }
  }
  return lines.join('\n')
}

function resolveAbsoluteCwd(
  rawCwd?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const expanded = rawCwd?.trim() ? expandEnvPlaceholders(rawCwd.trim(), env).trim() : ''
  if (expanded) return path.resolve(expanded)
  const cur = path.resolve(process.cwd())
  const execDir = path.resolve(path.dirname(process.execPath))
  const curCmp = process.platform === 'win32' ? cur.toLowerCase() : cur
  const execCmp = process.platform === 'win32' ? execDir.toLowerCase() : execDir
  const prefix = execCmp.endsWith(path.sep) ? execCmp : execCmp + path.sep
  if (curCmp === execCmp || curCmp.startsWith(prefix)) {
    return path.resolve(os.homedir() || os.tmpdir() || cur)
  }
  return cur
}

function stripOuterQuotes(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0]
    const last = raw[raw.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return raw.slice(1, -1)
    }
  }
  return raw
}

export function quoteWinCmdArg(arg: string): string {
  if (arg === '') return '""'
  if (!/[\s"&|<>()^%!,;=]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function resolveWindowsExecutableOnPath(cmd: string, env: NodeJS.ProcessEnv): string | null {
  const pathextRaw = env.PATHEXT ?? env.Pathext ?? '.COM;.EXE;.BAT;.CMD'
  const pathexts = pathextRaw
    .split(';')
    .map((e) => e.trim())
    .filter(Boolean)
  const hasSep = cmd.includes('/') || cmd.includes('\\')
  const hasExt = path.extname(cmd).length > 0

  if (hasSep) {
    if (hasExt) {
      return isExistingRegularFile(cmd) ? cmd : null
    }
    for (const ext of pathexts) {
      const candidate = `${cmd}${ext}`
      if (isExistingRegularFile(candidate)) return candidate
    }
    return isExistingRegularFile(cmd) ? cmd : null
  }

  const pathDirs = (env.PATH ?? env.Path ?? '')
    .split(';')
    .map((d) => stripOuterQuotes(d.trim()))
    .filter(Boolean)
  for (const dir of pathDirs) {
    if (hasExt) {
      const candidate = path.join(dir, cmd)
      if (isExistingRegularFile(candidate)) return candidate
    } else {
      for (const ext of pathexts) {
        const candidate = path.join(dir, `${cmd}${ext}`)
        if (isExistingRegularFile(candidate)) return candidate
      }
    }
  }
  return null
}

export function buildCrossPlatformSpawnSpec(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[]; windowsVerbatimArguments: boolean } {
  const cleanCmd = stripOuterQuotes(cmd.trim())
  if (platform !== 'win32') {
    return { file: cleanCmd, args, windowsVerbatimArguments: false }
  }
  const ext = path.extname(cleanCmd).toLowerCase()
  if (ext === '.exe' || ext === '.com') {
    return { file: cleanCmd, args, windowsVerbatimArguments: false }
  }
  let resolved: string | null = null
  if (ext !== '.cmd' && ext !== '.bat') {
    resolved = resolveWindowsExecutableOnPath(cleanCmd, env)
    if (resolved) {
      const resolvedExt = path.extname(resolved).toLowerCase()
      if (resolvedExt === '.exe' || resolvedExt === '.com') {
        return { file: resolved, args, windowsVerbatimArguments: false }
      }
    } else if (cleanCmd.includes('/') || cleanCmd.includes('\\')) {
      return { file: cleanCmd, args, windowsVerbatimArguments: false }
    }
  }
  const target = resolved ?? cleanCmd
  const inner = [quoteWinCmdArg(target), ...args.map(quoteWinCmdArg)].join(' ')
  const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe'
  return {
    file: comspec,
    args: ['/d', '/s', '/c', `"${inner}"`],
    windowsVerbatimArguments: true,
  }
}

export function resolveAgyQuotaInvocation(
  config: AgentExternalRuntimeConfig,
  env: NodeJS.ProcessEnv
): { command: string; args: string[] } | null {
  const rawCmd = config.command?.trim() ?? ''
  if (!rawCmd) return null
  const cmd = stripOuterQuotes(expandEnvPlaceholders(rawCmd, env).trim())
  if (!cmd) return null
  const expandedArgs = (config.args ?? []).map((a) => expandEnvPlaceholders(a, env))
  const acpIdx = expandedArgs.findIndex((a) => a === 'acp' || a === '--acp')
  let prefixArgs: string[]
  if (acpIdx >= 0) {
    prefixArgs = expandedArgs.slice(0, acpIdx)
  } else {
    const base = path.basename(cmd).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()
    prefixArgs = base === 'agy' ? [] : expandedArgs
  }
  return {
    command: cmd,
    args: [...prefixArgs, 'usage', '--json'],
  }
}

function supportsSessionCloseCap(init: InitializeResponse | null | undefined): boolean {
  const caps = init?.agentCapabilities as
    | {
        sessionCapabilities?: { close?: unknown }
        session_capabilities?: { close?: unknown }
      }
    | undefined
  const sessCaps = caps?.sessionCapabilities ?? caps?.session_capabilities
  return Boolean(sessCaps && sessCaps.close !== undefined && sessCaps.close !== null)
}

function supportsSessionResumeCap(init: InitializeResponse | null | undefined): boolean {
  const caps = init?.agentCapabilities as
    | {
        sessionCapabilities?: { resume?: unknown }
        session_capabilities?: { resume?: unknown }
      }
    | undefined
  const sessCaps = caps?.sessionCapabilities ?? caps?.session_capabilities
  return Boolean(sessCaps && sessCaps.resume !== undefined && sessCaps.resume !== null)
}

function isCapEnabled(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false
}

function getInitSessionCaps(init: InitializeResponse | null | undefined): Record<string, unknown> | null {
  const rec = init as
    | {
        agentCapabilities?: {
          sessionCapabilities?: unknown
          session_capabilities?: unknown
        }
        capabilities?: {
          session?: unknown
        }
      }
    | null
    | undefined
  const v1 = rec?.agentCapabilities?.sessionCapabilities ?? rec?.agentCapabilities?.session_capabilities
  if (v1 && typeof v1 === 'object' && !Array.isArray(v1)) {
    return v1 as Record<string, unknown>
  }
  const v2 = rec?.capabilities?.session
  if (v2 && typeof v2 === 'object' && !Array.isArray(v2)) {
    return v2 as Record<string, unknown>
  }
  return null
}

function supportsSessionForkCap(init: InitializeResponse | null | undefined): boolean {
  const sessCaps = getInitSessionCaps(init)
  return Boolean(sessCaps && isCapEnabled(sessCaps.fork))
}

function supportsSessionRewindCap(init: InitializeResponse | null | undefined): boolean {
  const sessCaps = getInitSessionCaps(init)
  return Boolean(sessCaps && isCapEnabled(sessCaps.rewind))
}

function isJsonRpcInvalidParamsError(err: unknown): boolean {
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === -32602) {
    return true
  }
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('-32602')
}

function attachStderrDetail(err: unknown, conn: AcpConnectionLike | null | undefined): Error {
  const baseMsg = err instanceof Error ? err.message : String(err)
  const tail = conn?.getStderrTail?.()?.trim()
  if (!tail || baseMsg.includes(tail)) {
    return err instanceof Error ? err : new Error(baseMsg)
  }
  const clipped = tail.length > 480 ? `…${tail.slice(-480)}` : tail
  return new Error(`${baseMsg}（stderr: ${clipped}）`)
}

const ACP_HANDSHAKE_TIMEOUT_MS = 35_000
const ACP_CLOSE_EOF_GRACE_MS = 2_000
const ACP_EXIT_STREAM_DRAIN_MS = 250
const ACP_CANCEL_GRACE_MS = 2_500
const ACP_CANCEL_NOTIFY_TIMEOUT_MS = 1_000
const CANCEL_TIMED_OUT = Symbol('acp-cancel-timed-out')

function createAbortError(message = 'Cancelled'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs?: number,
  timeoutLabel?: string
): Promise<T> {
  // Prevent unhandledRejection if the underlying promise is abandoned after abort/timeout.
  void promise.catch(() => undefined)
  if (signal.aborted) {
    return Promise.reject(createAbortError())
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(createAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`${timeoutLabel ?? 'ACP 请求'} 超时 (${timeoutMs}ms)`))
      }, timeoutMs)
      timer.unref?.()
    }
    promise.then(
      (val) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(val)
      },
      (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
    )
  })
}

async function defaultAcpConnectionFactory(
  _runtimeId: string,
  config: AgentExternalRuntimeConfig,
  handlers: AcpHandlers
): Promise<AcpConnectionLike> {
  if (!config.command?.trim()) {
    throw new Error('ACP 智能体缺少 command 启动命令配置')
  }
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  for (const [k, v] of Object.entries(config.env ?? {})) {
    env[k] = expandEnvPlaceholders(v, env)
  }
  const expandedCmd = stripOuterQuotes(expandEnvPlaceholders(config.command.trim(), env).trim())
  if (!expandedCmd) {
    throw new Error('ACP 智能体缺少 command 启动命令配置')
  }
  const expandedArgs = (config.args ?? []).map((a) => expandEnvPlaceholders(a, env))
  const cwd = resolveAbsoluteCwd(config.cwd, env)
  const spawnSpec = buildCrossPlatformSpawnSpec(expandedCmd, expandedArgs, env)

  const proc: ChildProcessWithoutNullStreams = spawn(spawnSpec.file, spawnSpec.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
    windowsHide: true,
  })

  const terminals = new Map<string, AcpTerminalEntry>()
  const cleanupTerminals = () => {
    for (const entry of terminals.values()) {
      if (entry.running) {
        entry.running = false
        killProcessTree(entry.child.pid, entry.child)
      }
    }
    terminals.clear()
  }

  let stderrTail = ''
  let exited = false
  let exitNotified = false
  let stdoutEnded = false
  let connClosed = false
  let lastExitErr: Error | undefined
  let forceKillTimer: NodeJS.Timeout | null = null
  let exitDrainTimer: NodeJS.Timeout | null = null
  let connRef: { close: (error?: unknown) => void } | null = null
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []

  const closeConnOnce = (reason?: Error) => {
    if (connClosed) return
    connClosed = true
    if (exitDrainTimer) {
      clearTimeout(exitDrainTimer)
      exitDrainTimer = null
    }
    try {
      connRef?.close(reason)
    } catch {
      // 忽略关闭时的竞态错误
    }
  }

  const notifyExitOnce = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitNotified) return
    exitNotified = true
    for (const listener of exitListeners) {
      try {
        listener(code, signal)
      } catch {
        // 忽略监听器异常
      }
    }
  }

  // 防止未处理的流错误导致主进程崩溃，同时保留 stderr 尾部用于诊断
  proc.stdin.on('error', () => undefined)
  proc.stdout.on('error', () => undefined)
  proc.stderr.on('error', () => undefined)
  proc.stdout.once('end', () => {
    stdoutEnded = true
  })
  proc.stdout.once('close', () => {
    stdoutEnded = true
  })
  proc.stderr.on('data', (chunk: Buffer | string) => {
    const text = String(chunk)
    stderrTail = (stderrTail + text).slice(-2048)
  })
  proc.once('error', (err) => {
    exited = true
    if (forceKillTimer) {
      clearTimeout(forceKillTimer)
      forceKillTimer = null
    }
    cleanupTerminals()
    lastExitErr = err
    closeConnOnce(err)
    notifyExitOnce(null, null)
  })
  proc.once('exit', (code, signal) => {
    exited = true
    if (forceKillTimer) {
      clearTimeout(forceKillTimer)
      forceKillTimer = null
    }
    cleanupTerminals()
    const exitErr = new Error(`ACP 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
    lastExitErr = exitErr
    notifyExitOnce(code, signal)
    if (!connClosed) {
      if (stdoutEnded) {
        setImmediate(() => closeConnOnce(exitErr))
      } else {
        exitDrainTimer = setTimeout(() => {
          exitDrainTimer = null
          closeConnOnce(exitErr)
          try {
            proc.stdout.destroy()
          } catch {
            // 忽略销毁 stdout 失败
          }
          try {
            proc.stderr.destroy()
          } catch {
            // 忽略销毁 stderr 失败
          }
        }, ACP_EXIT_STREAM_DRAIN_MS)
        exitDrainTimer.unref?.()
      }
    }
  })
  proc.once('close', () => {
    if (!connClosed) {
      closeConnOnce(lastExitErr)
    }
  })

  const stream = ndJsonStream(
    Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>
  )

  const app = new ClientApp()
    .onNotification<SessionNotification | null>(
      'session/update',
      (raw) => {
        if (!raw || typeof raw !== 'object') return null
        const rec = raw as { sessionId?: unknown; update?: unknown }
        if (typeof rec.sessionId !== 'string' || !rec.update || typeof rec.update !== 'object') {
          return null
        }
        return raw as SessionNotification
      },
      (ctx) => {
        if (ctx.params) handlers.onSessionUpdate(ctx.params)
      }
    )
    .onNotification<OpenCodeChildSessionUpdate | null>(
      OPENCODE_CHILD_UPDATE_METHOD,
      (raw) => parseOpenCodeChildSessionUpdate(raw),
      (ctx) => {
        if (ctx.params) handlers.onChildSessionUpdate?.(ctx.params)
      }
    )
    .onRequest('session/request_permission', async (ctx) => {
      return handlers.onPermissionRequest(ctx.params)
    })
    .onRequest('terminal/create', async (ctx) => {
      const p = ctx.params
      const termId = `term-${crypto.randomBytes(6).toString('hex')}`
      const termEnv: Record<string, string> = { ...env }
      if (Array.isArray(p.env)) {
        for (const item of p.env) {
          if (item?.name) termEnv[item.name] = item.value ?? ''
        }
      }
      const termCwd = p.cwd?.trim() ? resolveAbsoluteCwd(p.cwd) : cwd
      const args = Array.isArray(p.args) ? p.args : []
      const child = spawn(p.command, args, {
        cwd: termCwd,
        env: termEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: args.length === 0 || process.platform === 'win32',
        windowsHide: true,
      })
      const outputByteLimit =
        typeof p.outputByteLimit === 'number' && Number.isFinite(p.outputByteLimit) && p.outputByteLimit > 0
          ? Math.min(ACP_TERMINAL_MAX_OUTPUT_BYTES, Math.floor(p.outputByteLimit))
          : ACP_TERMINAL_MAX_OUTPUT_BYTES
      let resolveExit!: (st: { exitCode?: number | null; signal?: string | null }) => void
      const waitForExit = new Promise<{ exitCode?: number | null; signal?: string | null }>((resolve) => {
        resolveExit = resolve
      })
      const entry: AcpTerminalEntry = {
        id: termId,
        child,
        output: '',
        truncated: false,
        outputByteLimit,
        running: true,
        exitStatus: null,
        waitForExit,
      }
      child.stdout?.on('data', (chunk: Buffer | string) => appendTerminalChunk(entry, String(chunk)))
      child.stderr?.on('data', (chunk: Buffer | string) => appendTerminalChunk(entry, String(chunk)))
      child.once('error', (err) => {
        appendTerminalChunk(entry, `${err.message}\n`)
        if (child.pid === undefined) {
          entry.running = false
          const st = { exitCode: -1, signal: null }
          entry.exitStatus = st
          resolveExit(st)
        }
      })
      child.once('exit', (code, signal) => {
        entry.running = false
        const st = { exitCode: code, signal }
        entry.exitStatus = st
        resolveExit(st)
      })
      terminals.set(termId, entry)
      return { terminalId: termId }
    })
    .onRequest('terminal/output', async (ctx) => {
      const entry = terminals.get(ctx.params.terminalId)
      if (!entry) {
        return { output: '', truncated: false }
      }
      return {
        output: entry.output,
        truncated: entry.truncated,
        ...(entry.exitStatus ? { exitStatus: entry.exitStatus } : {}),
      }
    })
    .onRequest('terminal/wait_for_exit', async (ctx) => {
      const entry = terminals.get(ctx.params.terminalId)
      if (!entry) return { exitCode: null, signal: null }
      return entry.waitForExit
    })
    .onRequest('terminal/kill', async (ctx) => {
      const entry = terminals.get(ctx.params.terminalId)
      if (entry && entry.running) {
        entry.running = false
        killProcessTree(entry.child.pid, entry.child)
      }
      return {}
    })
    .onRequest('terminal/release', async (ctx) => {
      const entry = terminals.get(ctx.params.terminalId)
      if (entry) {
        if (entry.running) {
          entry.running = false
          killProcessTree(entry.child.pid, entry.child)
        }
        terminals.delete(ctx.params.terminalId)
      }
      return {}
    })
    .onRequest('elicitation/create', async (ctx) => {
      if (!handlers.onElicitationRequest) {
        return { action: 'decline' }
      }
      return handlers.onElicitationRequest(ctx.params)
    })

  const conn = app.connect(stream)
  connRef = conn
  if (connClosed) {
    try {
      conn.close(lastExitErr)
    } catch {
      // 忽略关闭时的竞态错误
    }
  }

  return {
    pid: proc.pid,
    request<T = unknown>(method: string, params: unknown): Promise<T> {
      return conn.agent.request(method as never, params as never) as Promise<T>
    },
    notify(method: string, params: unknown): Promise<void> {
      return conn.agent.notify(method as never, params as never)
    },
    getStderrTail(): string {
      return stderrTail.replace(/\s+/g, ' ').trim()
    },
    getTerminalOutput(terminalId: string) {
      const entry = terminals.get(terminalId)
      if (!entry) return undefined
      return {
        output: entry.output,
        exitCode: entry.exitStatus?.exitCode ?? null,
      }
    },
    onExit(listener) {
      if (exited) return
      exitListeners.push(listener)
    },
    close() {
      cleanupTerminals()
      closeConnOnce()
      try {
        proc.stdin.end()
      } catch {
        // 忽略 stdin 已关闭
      }
      if (!exited && !proc.killed && !forceKillTimer) {
        forceKillTimer = setTimeout(() => {
          forceKillTimer = null
          if (exited || proc.killed) return
          killProcessTree(proc.pid, proc)
        }, ACP_CLOSE_EOF_GRACE_MS)
        forceKillTimer.unref?.()
      }
    },
  }
}

const FALLBACK_ACP_MODELS: ProviderModelOption[] = [
  { id: 'default', label: '默认模型（跟随智能体）' },
]

export const ACP_SYNTHETIC_FULL_ACCESS_MODE_ID = 'full-access'
export const ACP_SYNTHETIC_FULL_ACCESS_MODE: ProviderModeOption = {
  id: ACP_SYNTHETIC_FULL_ACCESS_MODE_ID,
  label: '完全访问',
  desc: '自动批准工具权限请求，不再逐次弹窗确认',
  icon: 'ShieldOff',
  colorTier: 'dangerous',
  permissionTier: 'dangerous',
  isUnattended: true,
}

const MAX_PER_MODEL_REASONING_PROBE = 24
const PER_MODEL_PROBE_BUDGET_MS = 15_000
const PER_MODEL_PROBE_STEP_TIMEOUT_MS = 5_000

function findUnambiguousAllowOnce(
  options: RequestPermissionRequest['options']
): RequestPermissionRequest['options'][number] | null {
  const allowOptions = options.filter((o) => o.kind.startsWith('allow'))
  const allowOnce = allowOptions.find((o) => o.kind === 'allow_once')
  if (
    allowOnce &&
    new Set(allowOptions.map((o) => o.kind)).size === allowOptions.length
  ) {
    return allowOnce
  }
  return null
}

function extractAcpConfigOptions(resp: unknown): {
  models: ProviderModelOption[]
  modelConfigId: string
  currentModel?: string
  modes: ProviderModeOption[]
  modeConfigId: string
  modeMechanism?: ProviderModeMechanism
  currentMode?: string
  reasoningOptions: ReasoningOptionItem[]
  reasoningConfigId: string
  currentReasoning?: string
} {
  const models: ProviderModelOption[] = []
  const seenModels = new Set<string>()
  let modelConfigId = 'model'
  let currentModel: string | undefined

  const modes: ProviderModeOption[] = []
  const seenModes = new Set<string>()
  let modeConfigId = 'mode'
  let modeMechanism: ProviderModeMechanism | undefined
  let currentMode: string | undefined

  const reasoningOptions: ReasoningOptionItem[] = []
  const seenReasoning = new Set<string>()
  let reasoningConfigId = 'reasoning_effort'
  let currentReasoning: string | undefined

  const pushModel = (id: unknown, label?: unknown) => {
    if (typeof id !== 'string') return
    const trimmed = id.trim()
    if (!trimmed || seenModels.has(trimmed)) return
    seenModels.add(trimmed)
    models.push({
      id: trimmed,
      label: typeof label === 'string' && label.trim() ? label.trim() : trimmed,
    })
  }

  const pushMode = (id: unknown, label?: unknown, desc?: unknown) => {
    if (typeof id !== 'string') return
    const trimmed = id.trim()
    if (!trimmed || seenModes.has(trimmed)) return
    seenModes.add(trimmed)
    modes.push({
      id: trimmed,
      label: typeof label === 'string' && label.trim() ? label.trim() : trimmed,
      ...(typeof desc === 'string' && desc.trim() ? { desc: desc.trim() } : {}),
    })
  }

  const pushReasoning = (id: unknown, label?: unknown, desc?: unknown) => {
    if (typeof id !== 'string') return
    const trimmed = id.trim()
    if (seenReasoning.has(trimmed)) return
    seenReasoning.add(trimmed)
    reasoningOptions.push({
      id: trimmed,
      label:
        typeof label === 'string' && label.trim()
          ? label.trim()
          : trimmed || '默认（跟随提供方）',
      ...(typeof desc === 'string' && desc.trim() ? { desc: desc.trim() } : {}),
    })
  }

  if (resp && typeof resp === 'object') {
    const rec = resp as {
      modes?: {
        currentModeId?: string
        availableModes?: Array<{ id?: string; name?: string; description?: string | null }>
      } | null
      configOptions?: Array<{
        id?: string
        configId?: string
        category?: string
        currentValue?: unknown
        options?: Array<Record<string, unknown>>
      }>
      models?: {
        currentModelId?: string
        availableModels?: Array<{ modelId?: string; id?: string; name?: string }>
      }
    }

    if (Array.isArray(rec.modes?.availableModes) && rec.modes.availableModes.length > 0) {
      modeMechanism = 'session-mode'
      if (typeof rec.modes.currentModeId === 'string' && rec.modes.currentModeId.trim()) {
        currentMode = rec.modes.currentModeId.trim()
      }
      for (const item of rec.modes.availableModes) {
        pushMode(item?.id, item?.name, item?.description)
      }
    } else if (typeof rec.modes?.currentModeId === 'string' && rec.modes.currentModeId.trim()) {
      currentMode = rec.modes.currentModeId.trim()
    }

    if (Array.isArray(rec.configOptions)) {
      for (const opt of rec.configOptions) {
        const key = opt?.category || opt?.id || opt?.configId
        const isModelOpt = key === 'model' || opt?.id === 'model' || opt?.configId === 'model'
        const isModeOpt =
          opt?.category === 'mode' || opt?.id === 'mode' || opt?.configId === 'mode'
        const isReasoningOpt =
          opt?.category === 'thought_level' ||
          opt?.category === 'reasoning_effort' ||
          opt?.id === 'reasoning_effort' ||
          opt?.id === 'thought_level' ||
          opt?.configId === 'reasoning_effort' ||
          opt?.configId === 'thought_level'

        if (isModelOpt) {
          modelConfigId = opt.id || opt.configId || 'model'
          if (typeof opt.currentValue === 'string' && opt.currentValue.trim()) {
            currentModel = opt.currentValue.trim()
          }
          if (Array.isArray(opt.options)) {
            const nonEmptyGroupCount = opt.options.filter(
              (entry) =>
                entry &&
                typeof entry === 'object' &&
                Array.isArray(entry.options) &&
                entry.options.length > 0
            ).length
            for (const entry of opt.options) {
              if (!entry || typeof entry !== 'object') continue
              if (Array.isArray(entry.options)) {
                const groupName =
                  typeof entry.name === 'string' && entry.name.trim()
                    ? entry.name.trim()
                    : undefined
                for (const sub of entry.options as Array<{ value?: string; name?: string }>) {
                  const subName =
                    typeof sub?.name === 'string' && sub.name.trim()
                      ? sub.name.trim()
                      : typeof sub?.value === 'string'
                        ? sub.value.trim()
                        : undefined
                  const label =
                    nonEmptyGroupCount > 1 && groupName && subName
                      ? `${groupName} · ${subName}`
                      : subName
                  pushModel(sub?.value, label)
                }
              } else {
                pushModel(entry.value, entry.name)
              }
            }
          }
        } else if (isModeOpt) {
          modeConfigId = opt.id || opt.configId || 'mode'
          const hadSessionModes = modes.length > 0
          if (
            (!hadSessionModes || !currentMode) &&
            typeof opt.currentValue === 'string' &&
            opt.currentValue.trim()
          ) {
            currentMode = opt.currentValue.trim()
          }
          if (!hadSessionModes && Array.isArray(opt.options)) {
            modeMechanism = 'config-option'
            for (const entry of opt.options) {
              if (!entry || typeof entry !== 'object') continue
              if (Array.isArray(entry.options)) {
                for (const sub of entry.options as Array<{
                  value?: string
                  name?: string
                  description?: string
                }>) {
                  pushMode(sub?.value, sub?.name, sub?.description)
                }
              } else {
                pushMode(entry.value, entry.name, entry.description)
              }
            }
          }
        } else if (isReasoningOpt) {
          reasoningConfigId = opt.id || opt.configId || 'reasoning_effort'
          if (typeof opt.currentValue === 'string') {
            currentReasoning = opt.currentValue
          }
          if (Array.isArray(opt.options)) {
            for (const entry of opt.options) {
              if (!entry || typeof entry !== 'object') continue
              if (Array.isArray(entry.options)) {
                for (const sub of entry.options as Array<{
                  value?: string
                  name?: string
                  description?: string
                }>) {
                  pushReasoning(sub?.value, sub?.name, sub?.description)
                }
              } else {
                pushReasoning(entry.value, entry.name, entry.description)
              }
            }
          }
        }
      }
    }

    if (Array.isArray(rec.models?.availableModels)) {
      if (!currentModel && typeof rec.models.currentModelId === 'string' && rec.models.currentModelId.trim()) {
        currentModel = rec.models.currentModelId.trim()
      }
      for (const item of rec.models.availableModels) {
        pushModel(item?.modelId ?? item?.id, item?.name)
      }
    }
  }

  return {
    models,
    modelConfigId,
    ...(currentModel !== undefined ? { currentModel } : {}),
    modes,
    modeConfigId,
    ...(modeMechanism ? { modeMechanism } : {}),
    ...(currentMode !== undefined ? { currentMode } : {}),
    reasoningOptions,
    reasoningConfigId,
    currentReasoning,
  }
}

type ExtractedAcpConfig = ReturnType<typeof extractAcpConfigOptions>

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时 (${timeoutMs}ms)`)), timeoutMs)
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/**
 * 基于官方 `@agentclientprotocol/sdk`（`ClientApp` + `ndJsonStream`）构建的
 * ACP（Agent Client Protocol）运行时适配器。
 * 将外部编程智能体（如 OpenCode、Claude Code ACP、自定义 stdio ACP 智能体）
 * 直接桥接到 `ctx.agent` 的流式事件日志与内联权限审批卡片中。
 */
const ACP_QUOTA_TIMEOUT_MS = 30_000

export type AcpQuotaCommandRunner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }
) => Promise<string>

function defaultAcpQuotaCommandRunner(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const spec = buildCrossPlatformSpawnSpec(cmd, args, opts.env)
    const child = spawn(spec.file, spec.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      killProcessTree(child.pid, child)
      reject(new Error(`查询额度超时 (${opts.timeoutMs}ms)`))
    }, opts.timeoutMs)
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk)
    })
    child.once('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.once('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(stderr.trim() || `命令退出码 ${code ?? 'unknown'}`))
        return
      }
      resolve(stdout)
    })
  })
}

export function parseAgyUsageQuota(
  rawOutput: string,
  meta: { id: string; label: string; queriedAt?: number }
): ProviderRemainingQuota {
  const queriedAt = meta.queriedAt ?? Date.now()
  const base = {
    providerKey: `acp:${meta.id}`,
    providerKind: 'acp' as const,
    providerId: meta.id,
    providerLabel: meta.label,
    queriedAt,
  }
  const buckets: QuotaBucketItem[] = []
  const groupSummaryParts: string[] = []
  const trimmed = rawOutput.trim()
  if (!trimmed) {
    return {
      ...base,
      status: 'error',
      buckets: [],
      error: 'agy usage 返回空输出',
    }
  }

  let parsedJson: unknown = null
  try {
    parsedJson = JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        parsedJson = JSON.parse(trimmed.slice(start, end + 1))
      } catch {
        parsedJson = null
      }
    }
  }

  if (parsedJson && typeof parsedJson === 'object') {
    const root = parsedJson as {
      status?: unknown
      response?: unknown
      command?: {
        data?: {
          groups?: Array<{
            name?: unknown
            buckets?: Array<{
              id?: unknown
              name?: unknown
              description?: unknown
              window?: unknown
              remaining_fraction?: unknown
              reset_time?: unknown
            }>
          }>
        }
      }
    }
    const groups = root.command?.data?.groups
    if (Array.isArray(groups) && groups.length > 0) {
      for (const group of groups) {
        const groupName = typeof group?.name === 'string' ? group.name.trim() : ''
        const pctList: string[] = []
        const rawBuckets = Array.isArray(group?.buckets) ? group.buckets : []
        for (const b of rawBuckets) {
          const frac =
            typeof b?.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
              ? Math.max(0, Math.min(1, b.remaining_fraction))
              : undefined
          const remainingPercent =
            frac !== undefined ? Math.round(frac * 1000) / 10 : undefined
          const win = typeof b?.window === 'string' && b.window.trim() ? b.window.trim() : undefined
          const label =
            typeof b?.name === 'string' && b.name.trim()
              ? b.name.trim()
              : win || 'Remaining'
          const id =
            typeof b?.id === 'string' && b.id.trim()
              ? b.id.trim()
              : `${groupName || 'group'}-${win || buckets.length}`
          const resetAt =
            typeof b?.reset_time === 'string' && b.reset_time.trim()
              ? b.reset_time.trim()
              : undefined
          const description =
            typeof b?.description === 'string' && b.description.trim()
              ? b.description.trim()
              : undefined
          buckets.push({
            id,
            label,
            ...(groupName ? { group: groupName } : {}),
            ...(win ? { window: win } : {}),
            ...(remainingPercent !== undefined ? { remainingPercent } : {}),
            ...(description ? { description } : {}),
            ...(resetAt ? { resetAt } : {}),
          })
          if (remainingPercent !== undefined) {
            pctList.push(`${Math.round(remainingPercent)}%`)
          }
        }
        if (groupName && pctList.length > 0) {
          groupSummaryParts.push(`${groupName} ${pctList.join(' / ')}`)
        }
      }
    }
    if (buckets.length === 0 && typeof root.response === 'string' && root.response.trim()) {
      for (const line of root.response.split(/\r?\n/)) {
        const parts = line.split('\t').map((p) => p.trim())
        if (parts.length < 3) continue
        const [groupName, label, pctRaw, resetRaw] = parts
        const m = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw)
        const remainingPercent = m ? Math.max(0, Math.min(100, Number(m[1]))) : undefined
        const lowerLabel = label.toLowerCase()
        const win = lowerLabel.includes('week')
          ? 'weekly'
          : lowerLabel.includes('five hour') || lowerLabel.includes('5h')
            ? '5h'
            : undefined
        buckets.push({
          id: `${groupName}-${win || buckets.length}`.toLowerCase().replace(/\s+/g, '-'),
          label,
          ...(groupName ? { group: groupName } : {}),
          ...(win ? { window: win } : {}),
          ...(remainingPercent !== undefined ? { remainingPercent } : {}),
          ...(resetRaw ? { resetAt: resetRaw } : {}),
        })
      }
    }
  }

  if (buckets.length === 0) {
    for (const line of trimmed.split(/\r?\n/)) {
      const parts = line.split('\t').map((p) => p.trim())
      if (parts.length < 3) continue
      const [groupName, label, pctRaw, resetRaw] = parts
      const m = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw)
      if (!m) continue
      const remainingPercent = Math.max(0, Math.min(100, Number(m[1])))
      const lowerLabel = label.toLowerCase()
      const win = lowerLabel.includes('week')
        ? 'weekly'
        : lowerLabel.includes('five hour') || lowerLabel.includes('5h')
          ? '5h'
          : undefined
      buckets.push({
        id: `${groupName}-${win || buckets.length}`.toLowerCase().replace(/\s+/g, '-'),
        label,
        ...(groupName ? { group: groupName } : {}),
        ...(win ? { window: win } : {}),
        remainingPercent,
        ...(resetRaw ? { resetAt: resetRaw } : {}),
      })
    }
  }

  if (buckets.length === 0) {
    return {
      ...base,
      status: 'error',
      buckets: [],
      error: '无法解析 agy usage 输出',
    }
  }

  let summary = groupSummaryParts.join(' · ')
  if (!summary) {
    const byGroup = new Map<string, string[]>()
    for (const b of buckets) {
      if (b.remainingPercent === undefined) continue
      const g = b.group || 'Quota'
      const arr = byGroup.get(g) ?? []
      arr.push(`${Math.round(b.remainingPercent)}%`)
      byGroup.set(g, arr)
    }
    summary = Array.from(byGroup.entries())
      .map(([g, pcts]) => `${g} ${pcts.join(' / ')}`)
      .join(' · ')
  }

  return {
    ...base,
    status: 'ok',
    ...(summary ? { summary } : {}),
    buckets,
  }
}

export function resolveOpenCodeAuthExportInvocation(
  config: AgentExternalRuntimeConfig,
  env: NodeJS.ProcessEnv
): { command: string; args: string[] } | null {
  const rawCmd = config.command?.trim() ?? ''
  if (!rawCmd) return null
  const cmd = stripOuterQuotes(expandEnvPlaceholders(rawCmd, env).trim())
  if (!cmd) return null
  const expandedArgs = (config.args ?? []).map((a) => expandEnvPlaceholders(a, env))
  const acpIdx = expandedArgs.findIndex((a) => a === 'acp' || a === '--acp')
  let prefixArgs: string[]
  if (acpIdx >= 0) {
    prefixArgs = expandedArgs.slice(0, acpIdx)
  } else {
    const base = path.basename(cmd).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()
    prefixArgs = base === 'opencode' ? [] : expandedArgs
  }
  return {
    command: cmd,
    args: [...prefixArgs, 'auth', 'export', 'opencode-go'],
  }
}

export interface OpenCodeGoCredential {
  key: string
  source: 'env' | 'opencode-go' | 'opencode'
}

function readSecretStringFromEntry(entry: unknown): string | null {
  if (typeof entry === 'string') {
    const t = entry.trim()
    return t || null
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const rec = entry as Record<string, unknown>
  for (const field of ['key', 'apiKey', 'token', 'access', 'secret']) {
    const val = rec[field]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  if (Array.isArray(rec.accounts)) {
    for (const acc of rec.accounts) {
      const k = readSecretStringFromEntry(acc)
      if (k) return k
    }
  }
  return null
}

function classifyOpenCodeProviderKey(name: string): 'opencode-go' | 'opencode' | null {
  const clean = name.trim().toLowerCase().replace(/[\s_]+/g, '-')
  if (clean === 'opencode-go') return 'opencode-go'
  if (clean === 'opencode') return 'opencode'
  return null
}

function extractOpenCodeGoKeyFromValue(value: unknown): OpenCodeGoCredential | null {
  if (!value || typeof value !== 'object') return null
  let fallback: OpenCodeGoCredential | null = null

  const consider = (kind: 'opencode-go' | 'opencode', entry: unknown): OpenCodeGoCredential | null => {
    const key = readSecretStringFromEntry(entry)
    if (!key) return null
    if (kind === 'opencode-go') return { key, source: 'opencode-go' }
    if (!fallback) fallback = { key, source: 'opencode' }
    return null
  }

  const visitContainer = (node: unknown): OpenCodeGoCredential | null => {
    if (!node || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const item of node) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        for (const idField of ['id', 'provider', 'name']) {
          const rawId = rec[idField]
          if (typeof rawId !== 'string') continue
          const kind = classifyOpenCodeProviderKey(rawId)
          if (!kind) continue
          const hit = consider(kind, rec)
          if (hit) return hit
          break
        }
      }
      return null
    }

    const rec = node as Record<string, unknown>
    for (const [k, v] of Object.entries(rec)) {
      const kind = classifyOpenCodeProviderKey(k)
      if (!kind) continue
      const hit = consider(kind, v)
      if (hit) return hit
    }
    for (const wrapperKey of ['integrations', 'providers', 'credentials']) {
      const nested = rec[wrapperKey]
      if (nested && typeof nested === 'object') {
        const hit = visitContainer(nested)
        if (hit) return hit
      }
    }
    return null
  }

  return visitContainer(value) ?? fallback
}

/**
 * 从 OpenCode `auth.json` 或 `opencode auth export` 输出中安全提取 OpenCode Go 凭据。
 * 优先匹配 `opencode-go`（含 `OpenCode Go`），其次匹配 `opencode`；任何异常输入返回 `null`。
 */
export function extractOpenCodeGoApiKey(raw: unknown): OpenCodeGoCredential | null {
  if (raw === null || raw === undefined) return null
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      const objStart = trimmed.indexOf('{')
      const objEnd = trimmed.lastIndexOf('}')
      const arrStart = trimmed.indexOf('[')
      const arrEnd = trimmed.lastIndexOf(']')
      const useObj =
        objStart >= 0 && objEnd > objStart && (arrStart < 0 || objStart < arrStart)
      const slice = useObj
        ? trimmed.slice(objStart, objEnd + 1)
        : arrStart >= 0 && arrEnd > arrStart
          ? trimmed.slice(arrStart, arrEnd + 1)
          : ''
      if (!slice) return null
      try {
        parsed = JSON.parse(slice)
      } catch {
        return null
      }
    }
  }
  return extractOpenCodeGoKeyFromValue(parsed)
}

function normalizeOpenCodeResetAt(rec: Record<string, unknown>, queriedAt: number): string | undefined {
  for (const field of ['resetsAt', 'resetAt', 'reset_time']) {
    const val = rec[field]
    if (typeof val === 'string' && val.trim()) {
      const trimmed = val.trim()
      if (Number.isFinite(Date.parse(trimmed))) return trimmed
    } else if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      const ms = val < 1e12 ? val * 1000 : val
      return new Date(ms).toISOString()
    }
  }
  for (const field of ['resetInSec', 'reset_in_sec', 'resetInSeconds']) {
    const val = rec[field]
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return new Date(queriedAt + val * 1000).toISOString()
    }
  }
  return undefined
}

/**
 * 解析 OpenCode Go `/zen/go/v1/usage`（或 `/inference/go/v1/usage`）响应。
 */
export function parseOpenCodeGoUsageQuota(
  raw: unknown,
  meta: { id: string; label: string; queriedAt?: number }
): ProviderRemainingQuota {
  const queriedAt = meta.queriedAt ?? Date.now()
  const base = {
    providerKey: `acp:${meta.id}`,
    providerKind: 'acp' as const,
    providerId: meta.id,
    providerLabel: meta.label,
    queriedAt,
  }

  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) {
      return {
        ...base,
        status: 'error',
        buckets: [],
        error: '无法解析 OpenCode Go 额度响应',
      }
    }
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return {
        ...base,
        status: 'error',
        buckets: [],
        error: '无法解析 OpenCode Go 额度响应',
      }
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ...base,
      status: 'error',
      buckets: [],
      error: '无法解析 OpenCode Go 额度响应',
    }
  }

  const root = parsed as Record<string, unknown>
  const usageObj =
    root.usage && typeof root.usage === 'object' && !Array.isArray(root.usage)
      ? (root.usage as Record<string, unknown>)
      : root

  const windowSpecs: Array<{
    keys: readonly string[]
    id: string
    window: '5h' | 'weekly' | 'monthly'
    label: string
  }> = [
    {
      keys: ['rolling', 'rollingUsage', 'fiveHour', 'five_hour', '5h'],
      id: 'opencode-go-5h',
      window: '5h',
      label: 'Five Hour Limit Remaining',
    },
    {
      keys: ['weekly', 'weeklyUsage'],
      id: 'opencode-go-weekly',
      window: 'weekly',
      label: 'Weekly Limit Remaining',
    },
    {
      keys: ['monthly', 'monthlyUsage'],
      id: 'opencode-go-monthly',
      window: 'monthly',
      label: 'Monthly Limit Remaining',
    },
  ]

  const buckets: QuotaBucketItem[] = []
  const summaryParts: string[] = []
  for (const spec of windowSpecs) {
    let winEntry: Record<string, unknown> | null = null
    for (const key of spec.keys) {
      const candidate = usageObj[key]
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        winEntry = candidate as Record<string, unknown>
        break
      }
    }
    if (!winEntry) continue

    let usedPct: number | undefined
    for (const usedField of ['usedPercent', 'usagePercent', 'percent']) {
      const val = winEntry[usedField]
      if (typeof val === 'number' && Number.isFinite(val)) {
        usedPct = val
        break
      }
    }

    let remainingPercent: number | undefined
    if (usedPct !== undefined) {
      remainingPercent = Math.round(Math.max(0, Math.min(100, 100 - usedPct)) * 10) / 10
    } else if (
      typeof winEntry.remainingPercent === 'number' &&
      Number.isFinite(winEntry.remainingPercent)
    ) {
      remainingPercent = Math.round(Math.max(0, Math.min(100, winEntry.remainingPercent)) * 10) / 10
    } else if (
      typeof winEntry.remaining_fraction === 'number' &&
      Number.isFinite(winEntry.remaining_fraction)
    ) {
      remainingPercent =
        Math.round(Math.max(0, Math.min(1, winEntry.remaining_fraction)) * 1000) / 10
    } else if (winEntry.status === 'rate-limited') {
      remainingPercent = 0
    }

    const resetAt = normalizeOpenCodeResetAt(winEntry, queriedAt)
    if (remainingPercent === undefined && !resetAt) continue

    buckets.push({
      id: spec.id,
      label: spec.label,
      window: spec.window,
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      ...(resetAt ? { resetAt } : {}),
    })
    if (remainingPercent !== undefined) {
      summaryParts.push(`${spec.window} ${Math.round(remainingPercent)}%`)
    }
  }

  if (buckets.length === 0) {
    return {
      ...base,
      status: 'error',
      buckets: [],
      error: '无法解析 OpenCode Go 额度响应',
    }
  }

  const rawPlanType =
    typeof root.planType === 'string' && root.planType.trim()
      ? root.planType.trim()
      : typeof root.plan === 'string' && root.plan.trim()
        ? root.plan.trim()
        : 'OpenCode Go'

  return {
    ...base,
    status: 'ok',
    planType: rawPlanType,
    ...(summaryParts.length > 0 ? { summary: summaryParts.join(' · ') } : {}),
    buckets,
  }
}

export class AcpRuntimeAdapter implements AgentRuntimeAdapter {
  readonly id: string
  readonly label: string
  readonly kind = 'external' as const

  private readonly config: AgentExternalRuntimeConfig
  private readonly permissionBridge?: AcpPermissionBridge
  private readonly questionBridge?: AcpQuestionBridge
  private readonly connectionFactory: AcpConnectionFactory
  private readonly sessionMap = new Map<string, string>() // localSessionId -> acpSessionId
  private readonly localSessionByAcpSession = new Map<string, string>() // acpSessionId -> localSessionId
  private readonly sessionMcpTools = new Map<string, Set<string>>() // localSessionId -> exposed MCP tool names
  private readonly activeRunByAcpSession = new Map<
    string,
    {
      localSessionId: string
      runId: string
      localUserMessageId?: string
      phase: 'prompt' | 'background-wait' | 'unsolicited-background'
      disallowUnattendedMode?: boolean
      needsParagraphBreakBeforeNextText?: boolean
      finishBackground?: AcpBackgroundContinuationHandle['finish']
      interruptedBackground?: boolean
      conn: AcpConnectionLike
      onConnExit?: (err: Error) => void
      emit: (ev: AgentEvent) => void
    }
  >()
  private readonly cursorsByAcpSession = new Map<string, Map<string, AcpSessionCursorRecord>>()
  private readonly entityToLocalUserMsgByAcpSession = new Map<string, Map<string, string>>()
  private readonly pendingClientRewindByAcpSession = new Map<
    string,
    { cursorId: string; sawNotification: boolean }
  >()
  private cursorSeq = 0
  private readonly activeSessionByRun = new Map<string, string>() // runId -> acpSessionId
  private readonly activeConnByRun = new Map<string, AcpConnectionLike>() // runId -> conn
  private readonly childSessionsByAcpSession = new Map<
    string,
    Map<string, AcpChildSessionRecord>
  >()
  private readonly sessionBackgroundStates = new Map<string, AcpSessionBackgroundState>()
  private readonly sessionCwdByAcpSession = new Map<string, string>()
  private readonly resumableAcpSessionByLocal = new Map<
    string,
    { acpSessionId: string; cwd: string }
  >()
  private readonly cancelGraceMs: number
  private readonly exitGraceMs: number
  private readonly backgroundTextIdleMs: number
  private readonly backgroundStepIdleMs: number
  private readonly onBackgroundSessionActivity?: (info: {
    runtimeId: string
    localSessionId: string
    acpSessionId: string
  }) => AcpBackgroundContinuationHandle | null
  private readonly toolSnapshots = new Map<string, AcpToolSnapshot>() // `${acpSessionId}:${toolCallId}` -> snapshot
  private readonly lastAppliedReasoningBySession = new Map<string, string>() // acpSessionId -> last explicit reasoning value
  private readonly lastAppliedModeBySession = new Map<string, string>() // acpSessionId -> last applied modeId
  private readonly autoAcceptByAcpSession = new Map<string, boolean>() // acpSessionId -> synthetic full-access enabled
  private readonly nativeModeByAcpSession = new Map<string, string>() // acpSessionId -> last reported native modeId
  private readonly pendingAutoApprovableToolCalls = new Map<string, Set<string>>() // acpSessionId -> unambiguous waiting toolCallIds
  private readonly suppressingModeUpdates = new Set<string>() // acpSessionId currently applying/restoring target mode
  private readonly quotaRunner: AcpQuotaCommandRunner
  private readonly onDiscoveryUpdate?: (snapshot: ProviderDiscoveryCacheEntry) => void
  private readonly onModeEvent?: (ev: Extract<AgentEvent, { type: 'mode-updated' }>) => void
  private readonly onSessionCursorsChanged?: (info: {
    runtimeId: string
    localSessionId: string
    acpSessionId: string
  }) => void
  private readonly onAgentInitiatedRewind?: (info: {
    runtimeId: string
    localSessionId: string
    acpSessionId: string
    cursorId: string
    localUserMessageId?: string
    anchorType?: string
    anchorPosition?: string
  }) => void
  private readonly onSessionBound?: (info: {
    runtimeId: string
    localSessionId: string
    acpSessionId: string
    cwd: string
  }) => void
  private conn: AcpConnectionLike | null = null
  private initInfo: InitializeResponse | null = null
  private connectPromise: Promise<AcpConnectionLike> | null = null
  private capProbePromise: Promise<void> | null = null
  private cachedSupportsFork?: boolean
  private cachedSupportsRewind?: boolean
  private cachedModels: ProviderModelOption[] | null = null
  private cachedCurrentModel: string | undefined = undefined
  private cachedModelConfigId = 'model'
  private cachedModes: ProviderModeOption[] | null = null
  private cachedCurrentMode: string | undefined = undefined
  private cachedModeConfigId = 'mode'
  private cachedModeMechanism: ProviderModeMechanism | undefined = undefined
  private cachedReasoningOptions: ReasoningOptionItem[] | null = null
  private cachedReasoningConfigId = 'reasoning_effort'
  private cachedCurrentReasoning: string | undefined = undefined
  private cachedReasoningByModel: Record<string, ProviderReasoningSnapshot> = {}
  /** 缓存的思考等级列表所属的模型（undefined 表示智能体的默认模型）。 */
  private cachedAppliedModelId: string | undefined = undefined
  /** 智能体是否上报过 `configOptions`（若无则模型列表不随 modelId 切换，可直接复用缓存）。 */
  private supportsConfigOptions = false
  private cachedSlashCommands: AgentSlashCommand[] = []

  constructor(opts: {
    id: string
    config: AgentExternalRuntimeConfig
    permissionBridge?: AcpPermissionBridge
    questionBridge?: AcpQuestionBridge
    connectionFactory?: AcpConnectionFactory
    quotaRunner?: AcpQuotaCommandRunner
    onDiscoveryUpdate?: (snapshot: ProviderDiscoveryCacheEntry) => void
    onModeEvent?: (ev: Extract<AgentEvent, { type: 'mode-updated' }>) => void
    onSessionCursorsChanged?: (info: {
      runtimeId: string
      localSessionId: string
      acpSessionId: string
    }) => void
    onAgentInitiatedRewind?: (info: {
      runtimeId: string
      localSessionId: string
      acpSessionId: string
      cursorId: string
      localUserMessageId?: string
      anchorType?: string
      anchorPosition?: string
    }) => void
    onSessionBound?: (info: {
      runtimeId: string
      localSessionId: string
      acpSessionId: string
      cwd: string
    }) => void
    onBackgroundSessionActivity?: (info: {
      runtimeId: string
      localSessionId: string
      acpSessionId: string
    }) => AcpBackgroundContinuationHandle | null
    cancelGraceMs?: number
    exitGraceMs?: number
    backgroundTextIdleMs?: number
    backgroundStepIdleMs?: number
  }) {
    this.id = opts.id
    this.config = opts.config
    this.label = opts.config.label?.trim() || `${opts.id} (ACP)`
    this.permissionBridge = opts.permissionBridge
    this.questionBridge = opts.questionBridge
    this.connectionFactory = opts.connectionFactory ?? defaultAcpConnectionFactory
    this.quotaRunner = opts.quotaRunner ?? defaultAcpQuotaCommandRunner
    this.onDiscoveryUpdate = opts.onDiscoveryUpdate
    this.onModeEvent = opts.onModeEvent
    this.onSessionCursorsChanged = opts.onSessionCursorsChanged
    this.onAgentInitiatedRewind = opts.onAgentInitiatedRewind
    this.onSessionBound = opts.onSessionBound
    this.onBackgroundSessionActivity = opts.onBackgroundSessionActivity
    this.cancelGraceMs = opts.cancelGraceMs ?? ACP_CANCEL_GRACE_MS
    this.exitGraceMs = opts.exitGraceMs ?? ACP_EXIT_STREAM_DRAIN_MS
    this.backgroundTextIdleMs = opts.backgroundTextIdleMs ?? ACP_BG_TEXT_IDLE_MS
    this.backgroundStepIdleMs = opts.backgroundStepIdleMs ?? ACP_BG_STEP_IDLE_MS
  }

  private isAntigravityRuntime(initInfo?: InitializeResponse | null): boolean {
    const idLower = this.id.toLowerCase()
    if (idLower === 'agy' || idLower.includes('antigravity')) return true
    const cmdRaw = this.config.command?.trim() ?? ''
    if (cmdRaw) {
      const expanded = stripOuterQuotes(expandEnvPlaceholders(cmdRaw, process.env).trim())
      const base = path.basename(expanded).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
      if (base === 'agy') return true
    }
    return (initInfo ?? this.initInfo)?.agentInfo?.name === 'Antigravity ACP Server'
  }

  private isOpenCodeRuntime(initInfo?: InitializeResponse | null): boolean {
    const idLower = this.id.toLowerCase()
    if (idLower === 'opencode' || idLower === 'opencode-acp' || idLower.startsWith('opencode-')) {
      return true
    }
    const cmdRaw = this.config.command?.trim() ?? ''
    if (cmdRaw) {
      const expanded = stripOuterQuotes(expandEnvPlaceholders(cmdRaw, process.env).trim())
      const base = path.basename(expanded).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()
      if (base === 'opencode') return true
    }
    return Boolean((initInfo ?? this.initInfo)?.agentInfo?.name?.toLowerCase().includes('opencode'))
  }

  private async resolveOpenCodeGoCredential(
    env: NodeJS.ProcessEnv
  ): Promise<OpenCodeGoCredential | null> {
    const envGoKey = env.OPENCODE_GO_API_KEY?.trim()
    if (envGoKey) return { key: envGoKey, source: 'env' }
    const envGenericKey = env.OPENCODE_API_KEY?.trim()
    if (envGenericKey) return { key: envGenericKey, source: 'opencode' }

    const explicitAuthFile = env.OPENCODE_AUTH_FILE?.trim()
    const candidateFiles: string[] = []
    if (explicitAuthFile) {
      candidateFiles.push(explicitAuthFile)
    } else {
      if (env.XDG_DATA_HOME?.trim()) {
        candidateFiles.push(path.join(env.XDG_DATA_HOME.trim(), 'opencode', 'auth.json'))
      }
      candidateFiles.push(path.join(os.homedir(), '.local', 'share', 'opencode', 'auth.json'))
      if (env.LOCALAPPDATA?.trim()) {
        candidateFiles.push(path.join(env.LOCALAPPDATA.trim(), 'opencode', 'auth.json'))
      }
      if (env.APPDATA?.trim()) {
        candidateFiles.push(path.join(env.APPDATA.trim(), 'opencode', 'auth.json'))
      }
    }

    const seenFiles = new Set<string>()
    for (const filePath of candidateFiles) {
      if (!filePath || seenFiles.has(filePath)) continue
      seenFiles.add(filePath)
      try {
        const text = await fsp.readFile(filePath, 'utf8')
        const cred = extractOpenCodeGoApiKey(text)
        if (cred) return cred
      } catch {
        // 文件不存在或不可读时继续尝试下一候选路径
      }
    }

    const invocation = resolveOpenCodeAuthExportInvocation(this.config, env)
    if (!invocation) return null
    const cwd = resolveAbsoluteCwd(this.config.cwd, env)
    try {
      const out = await this.quotaRunner(invocation.command, invocation.args, {
        cwd,
        env,
        timeoutMs: OPENCODE_QUOTA_TIMEOUT_MS,
      })
      const cred = extractOpenCodeGoApiKey(out)
      if (cred) return cred
    } catch {
      // 回退到不带参数的 `auth export`
    }
    try {
      const fallbackArgs = invocation.args.slice(0, -1)
      const out = await this.quotaRunner(invocation.command, fallbackArgs, {
        cwd,
        env,
        timeoutMs: OPENCODE_QUOTA_TIMEOUT_MS,
      })
      return extractOpenCodeGoApiKey(out)
    } catch {
      return null
    }
  }

  private async queryOpenCodeGoQuota(): Promise<ProviderRemainingQuota | null> {
    const queriedAt = Date.now()
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const [k, v] of Object.entries(this.config.env ?? {})) {
      env[k] = expandEnvPlaceholders(v, env)
    }
    const cred = await this.resolveOpenCodeGoCredential(env)
    if (!cred) return null

    const customUrl = env.OPENCODE_GO_USAGE_URL?.trim()
    const primaryUrl = customUrl || OPENCODE_GO_USAGE_DEFAULT_URL
    const urls = customUrl ? [primaryUrl] : [primaryUrl, OPENCODE_GO_USAGE_FALLBACK_URL]

    const fetchWithTimeout = async (url: string): Promise<Response> => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), OPENCODE_QUOTA_TIMEOUT_MS)
      try {
        return await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${cred.key}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }
    }

    try {
      let resp = await fetchWithTimeout(urls[0])
      if (resp.status === 404 && urls.length > 1) {
        resp = await fetchWithTimeout(urls[1])
      }
      if (resp.status === 403 && cred.source === 'opencode') {
        return null
      }
      if (!resp.ok) {
        return {
          providerKey: `acp:${this.id}`,
          providerKind: 'acp',
          providerId: this.id,
          providerLabel: this.label,
          status: 'error',
          buckets: [],
          error: `查询 OpenCode Go 额度失败 (HTTP ${resp.status})`,
          queriedAt: Date.now(),
        }
      }
      const text = await resp.text()
      return parseOpenCodeGoUsageQuota(text, {
        id: this.id,
        label: this.label,
        queriedAt,
      })
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      const safeMsg = cred.key ? rawMsg.split(cred.key).join('[REDACTED]') : rawMsg
      return {
        providerKey: `acp:${this.id}`,
        providerKind: 'acp',
        providerId: this.id,
        providerLabel: this.label,
        status: 'error',
        buckets: [],
        error: safeMsg || '查询 OpenCode Go 额度失败',
        queriedAt: Date.now(),
      }
    }
  }

  private getAutoAcceptConfig(
    initInfo?: InitializeResponse | null
  ): { mode: ProviderModeOption; nativeMode: string } | null {
    if (!this.isAntigravityRuntime(initInfo)) return null
    return { mode: ACP_SYNTHETIC_FULL_ACCESS_MODE, nativeMode: 'default' }
  }

  private decorateModes(
    nativeModes: ProviderModeOption[],
    initInfo?: InitializeResponse | null
  ): ProviderModeOption[] {
    const hint = this.isAntigravityRuntime(initInfo) ? 'agy' : this.id
    const decorated = nativeModes.map((m) => enrichProviderModeOption({ ...m }, hint))
    const autoAcceptCfg = this.getAutoAcceptConfig(initInfo)
    if (
      autoAcceptCfg &&
      decorated.length > 0 &&
      decorated.some((m) => m.id === autoAcceptCfg.nativeMode) &&
      !decorated.some((m) => m.id === autoAcceptCfg.mode.id || m.isUnattended === true)
    ) {
      decorated.push({ ...autoAcceptCfg.mode })
    }
    return decorated
  }

  hydrateFromCache(entry: ProviderDiscoveryCacheEntry | null): void {
    if (!entry) return
    if (entry.models.length > 0) {
      this.cachedModels = entry.models.map((m) => ({ ...m }))
    }
    if (entry.currentModel !== undefined) this.cachedCurrentModel = entry.currentModel
    if (entry.modelConfigId) this.cachedModelConfigId = entry.modelConfigId
    if (entry.modes && entry.modes.length > 0) {
      this.cachedModes = this.decorateModes(entry.modes)
    }
    if (entry.currentMode !== undefined) this.cachedCurrentMode = entry.currentMode
    if (entry.modeConfigId) this.cachedModeConfigId = entry.modeConfigId
    if (entry.modeMechanism) this.cachedModeMechanism = entry.modeMechanism
    if (entry.reasoningOptions && entry.reasoningOptions.length > 0) {
      this.cachedReasoningOptions = entry.reasoningOptions.map((r) => ({ ...r }))
    }
    if (entry.currentReasoning !== undefined) this.cachedCurrentReasoning = entry.currentReasoning
    if (entry.reasoningConfigId) this.cachedReasoningConfigId = entry.reasoningConfigId
    if (entry.reasoningByModel) {
      this.cachedReasoningByModel = Object.fromEntries(
        Object.entries(entry.reasoningByModel).map(([k, v]) => [
          k,
          {
            options: v.options.map((r) => ({ ...r })),
            ...(v.current !== undefined ? { current: v.current } : {}),
          },
        ])
      )
    }
    if (entry.modelConfigId || entry.reasoningConfigId || entry.modeConfigId) {
      this.supportsConfigOptions = true
    }
    if (entry.supportsFork !== undefined) this.cachedSupportsFork = entry.supportsFork
    if (entry.supportsRewind !== undefined) this.cachedSupportsRewind = entry.supportsRewind
  }

  getDiscoverySnapshot(): ProviderDiscoveryCacheEntry | null {
    const hasModels = Boolean(this.cachedModels && this.cachedModels.length > 0)
    const hasModes = Boolean(this.cachedModes && this.cachedModes.length > 0)
    const hasCaps = this.cachedSupportsFork !== undefined || this.cachedSupportsRewind !== undefined
    if (!hasModels && !hasModes && !hasCaps) return null
    return {
      providerKind: 'acp',
      providerId: this.id,
      models: hasModels ? this.cachedModels!.map((m) => ({ ...m })) : [],
      source: hasModels ? 'acp' : 'catalog',
      ...(this.cachedCurrentModel !== undefined ? { currentModel: this.cachedCurrentModel } : {}),
      ...(hasModes ? { modes: this.cachedModes!.map((m) => ({ ...m })) } : {}),
      ...(this.cachedCurrentMode !== undefined ? { currentMode: this.cachedCurrentMode } : {}),
      ...(this.cachedModeMechanism ? { modeMechanism: this.cachedModeMechanism } : {}),
      ...(this.cachedModeConfigId ? { modeConfigId: this.cachedModeConfigId } : {}),
      ...(this.cachedModelConfigId ? { modelConfigId: this.cachedModelConfigId } : {}),
      ...(this.cachedReasoningConfigId ? { reasoningConfigId: this.cachedReasoningConfigId } : {}),
      ...(this.cachedReasoningOptions && this.cachedReasoningOptions.length > 0
        ? { reasoningOptions: this.cachedReasoningOptions.map((r) => ({ ...r })) }
        : {}),
      ...(this.cachedCurrentReasoning !== undefined
        ? { currentReasoning: this.cachedCurrentReasoning }
        : {}),
      ...(Object.keys(this.cachedReasoningByModel).length > 0
        ? {
            reasoningByModel: Object.fromEntries(
              Object.entries(this.cachedReasoningByModel).map(([k, v]) => [
                k,
                {
                  options: v.options.map((r) => ({ ...r })),
                  ...(v.current !== undefined ? { current: v.current } : {}),
                },
              ])
            ),
          }
        : {}),
      ...(this.cachedSupportsFork !== undefined ? { supportsFork: this.cachedSupportsFork } : {}),
      ...(this.cachedSupportsRewind !== undefined ? { supportsRewind: this.cachedSupportsRewind } : {}),
      updatedAt: Date.now(),
    }
  }

  private recordInitCapabilities(init: InitializeResponse | null | undefined): void {
    if (!init) return
    const nextFork = supportsSessionForkCap(init)
    const nextRewind = supportsSessionRewindCap(init)
    const changed =
      this.cachedSupportsFork !== nextFork || this.cachedSupportsRewind !== nextRewind
    this.cachedSupportsFork = nextFork
    this.cachedSupportsRewind = nextRewind
    if (changed) {
      const snap = this.getDiscoverySnapshot()
      if (snap) this.onDiscoveryUpdate?.(snap)
    }
  }

  hasKnownSessionActionCaps(): boolean {
    return (
      Boolean(this.initInfo) ||
      this.cachedSupportsFork !== undefined ||
      this.cachedSupportsRewind !== undefined
    )
  }

  async probeCapabilitiesIfUnknown(): Promise<void> {
    if (this.hasKnownSessionActionCaps()) return
    if (this.capProbePromise) return this.capProbePromise
    this.capProbePromise = (async () => {
      try {
        await this.testConnection()
      } catch {
        // 探测失败不抛错，留待后续交互重试
      } finally {
        this.capProbePromise = null
      }
    })()
    return this.capProbePromise
  }

  listSlashCommands(): AgentSlashCommand[] {
    return this.cachedSlashCommands.slice()
  }

  getConfig(): AgentExternalRuntimeConfig {
    return this.config
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.config.enabled) {
      return { ok: false, reason: `${this.label} 未启用` }
    }
    if (!this.config.command?.trim()) {
      return { ok: false, reason: `${this.label} 缺少 command 启动命令` }
    }
    return { ok: true }
  }

  /**
   * 缓存智能体上报的 `configOptions` 与 `modes` 列表中的模型、模式与思考等级信息。
   * `appliedModel` 为该列表所适用的模型（undefined 表示智能体默认模型）。
   * 接受 `session/new` 响应、`session/set_config_option` 响应或 `config_option_update` 通知。
   */
  private rememberConfigOptions(
    resp: unknown,
    appliedModel: string | undefined,
    opts?: {
      emitDiscovery?: boolean
      sessionIdForEvent?: string
      runIdForEvent?: string
      acpSessionId?: string
      initInfo?: InitializeResponse | null
    }
  ): ExtractedAcpConfig {
    const prevMode = this.cachedCurrentMode
    const prevModesJson = JSON.stringify(this.cachedModes ?? [])
    const prevModelsJson = JSON.stringify(this.cachedModels ?? [])
    const prevReasoningJson = JSON.stringify(this.cachedReasoningOptions ?? [])
    const extracted = extractAcpConfigOptions(resp)
    const autoAcceptCfg = this.getAutoAcceptConfig(opts?.initInfo)
    if (extracted.models.length > 0) {
      this.cachedModels = extracted.models
      this.cachedModelConfigId = extracted.modelConfigId
    }
    if (extracted.currentModel !== undefined) {
      this.cachedCurrentModel = extracted.currentModel
    }
    if (extracted.modes.length > 0) {
      this.cachedModes = this.decorateModes(extracted.modes, opts?.initInfo)
      if (extracted.modeMechanism) this.cachedModeMechanism = extracted.modeMechanism
      if (extracted.modeConfigId) this.cachedModeConfigId = extracted.modeConfigId
    } else if (extracted.modeConfigId && extracted.modeConfigId !== 'mode') {
      this.cachedModeConfigId = extracted.modeConfigId
    }
    const modeSuppressed = Boolean(
      opts?.acpSessionId && this.suppressingModeUpdates.has(opts.acpSessionId)
    )
    if (extracted.currentMode !== undefined) {
      if (opts?.acpSessionId) {
        this.nativeModeByAcpSession.set(opts.acpSessionId, extracted.currentMode)
      }
      if (!modeSuppressed) {
        if (
          opts?.acpSessionId &&
          autoAcceptCfg &&
          this.autoAcceptByAcpSession.get(opts.acpSessionId) === true
        ) {
          if (extracted.currentMode !== autoAcceptCfg.nativeMode) {
            this.autoAcceptByAcpSession.set(opts.acpSessionId, false)
            this.cachedCurrentMode = extracted.currentMode
          } else {
            this.cachedCurrentMode = autoAcceptCfg.mode.id
          }
        } else {
          this.cachedCurrentMode = extracted.currentMode
        }
      }
    }
    const rec = resp as { configOptions?: unknown } | null
    const cleanExtractedModel =
      extracted.currentModel && extracted.currentModel !== 'default'
        ? extracted.currentModel
        : undefined
    const cleanAppliedModel =
      appliedModel && appliedModel !== 'default' ? appliedModel : undefined
    const effectiveAppliedModel =
      cleanExtractedModel ?? cleanAppliedModel ?? this.cachedCurrentModel
    if (rec && Array.isArray(rec.configOptions)) {
      this.supportsConfigOptions = true
      // 缺少思考等级选项表示当前模型不支持思考等级：丢弃过期缓存。
      const hasReasoning = extracted.reasoningOptions.length > 0
      this.cachedReasoningOptions = hasReasoning ? extracted.reasoningOptions : null
      this.cachedCurrentReasoning = hasReasoning ? extracted.currentReasoning : undefined
      if (hasReasoning) this.cachedReasoningConfigId = extracted.reasoningConfigId
      this.cachedAppliedModelId = cleanExtractedModel ?? appliedModel
      if (effectiveAppliedModel && effectiveAppliedModel !== 'default') {
        this.cachedReasoningByModel[effectiveAppliedModel] = {
          options: hasReasoning ? extracted.reasoningOptions.map((r) => ({ ...r })) : [],
          ...(hasReasoning && extracted.currentReasoning !== undefined
            ? { current: extracted.currentReasoning }
            : {}),
        }
      }
    }
    if (opts?.emitDiscovery) {
      const modesChanged =
        !modeSuppressed &&
        (prevMode !== this.cachedCurrentMode ||
          prevModesJson !== JSON.stringify(this.cachedModes ?? []))
      const changed =
        modesChanged ||
        prevModelsJson !== JSON.stringify(this.cachedModels ?? []) ||
        prevReasoningJson !== JSON.stringify(this.cachedReasoningOptions ?? [])
      if (modesChanged && this.cachedCurrentMode && opts.sessionIdForEvent) {
        this.onModeEvent?.({
          type: 'mode-updated',
          sessionId: opts.sessionIdForEvent,
          ...(opts.runIdForEvent ? { runId: opts.runIdForEvent } : {}),
          runtimeId: this.id,
          currentMode: this.cachedCurrentMode,
          ...(this.cachedModes && this.cachedModes.length > 0
            ? { modes: this.cachedModes.map((m) => ({ ...m })) }
            : {}),
          ts: Date.now(),
        })
      }
      if (changed) {
        const snap = this.getDiscoverySnapshot()
        if (snap) this.onDiscoveryUpdate?.(snap)
      }
    }
    return extracted
  }

  private getOrCreateBackgroundState(acpSessionId: string): AcpSessionBackgroundState {
    let st = this.sessionBackgroundStates.get(acpSessionId)
    if (!st) {
      st = {
        inFlightParentToolIds: new Set(),
        pendingInteractions: 0,
        retryScheduled: false,
        compacting: false,
        lastActivityKind: 'none',
        lastActivityTs: Date.now(),
        settleTimer: null,
      }
      this.sessionBackgroundStates.set(acpSessionId, st)
    }
    return st
  }

  private clearBackgroundSettleTimer(acpSessionId: string): void {
    const st = this.sessionBackgroundStates.get(acpSessionId)
    if (st?.settleTimer) {
      clearTimeout(st.settleTimer)
      st.settleTimer = null
    }
  }

  private getTrackedOpenChildCount(acpSessionId: string): number {
    const map = this.childSessionsByAcpSession.get(acpSessionId)
    if (!map) return 0
    let count = 0
    for (const rec of map.values()) {
      if (rec.trackedLifecycle && (rec.status === 'created' || rec.status === 'running')) {
        count += 1
      }
    }
    return count
  }

  private canBackgroundSettle(acpSessionId: string): boolean {
    if (this.getTrackedOpenChildCount(acpSessionId) > 0) return false
    const st = this.sessionBackgroundStates.get(acpSessionId)
    if (!st) return true
    if (st.inFlightParentToolIds.size > 0) return false
    if (st.pendingInteractions > 0) return false
    if (st.retryScheduled) return false
    if (st.compacting) return false
    return true
  }

  private scheduleBackgroundSettleIfEligible(acpSessionId: string): void {
    const active = this.activeRunByAcpSession.get(acpSessionId)
    if (
      !active ||
      (active.phase !== 'background-wait' && active.phase !== 'unsolicited-background')
    ) {
      return
    }
    this.clearBackgroundSettleTimer(acpSessionId)
    if (!this.canBackgroundSettle(acpSessionId)) {
      return
    }
    const st = this.getOrCreateBackgroundState(acpSessionId)
    const delayMs =
      st.lastActivityKind === 'text' ? this.backgroundTextIdleMs : this.backgroundStepIdleMs
    st.settleTimer = setTimeout(() => {
      st.settleTimer = null
      if (!this.canBackgroundSettle(acpSessionId)) return
      const current = this.activeRunByAcpSession.get(acpSessionId)
      if (!current) return
      if (current.phase === 'background-wait') {
        const settleCb = st.onIdleSettled
        st.onIdleSettled = undefined
        settleCb?.()
      } else if (current.phase === 'unsolicited-background') {
        this.finishUnsolicitedBackgroundRun(acpSessionId, 'idle')
      }
    }, Math.max(0, delayMs))
    st.settleTimer.unref?.()
  }

  private touchBackgroundActivity(acpSessionId: string, kind: AcpBackgroundActivityKind): void {
    const st = this.getOrCreateBackgroundState(acpSessionId)
    st.lastActivityKind = kind
    st.lastActivityTs = Date.now()
    this.scheduleBackgroundSettleIfEligible(acpSessionId)
  }

  private tryAttachUnsolicitedBackgroundRun(acpSessionId: string) {
    const existing = this.activeRunByAcpSession.get(acpSessionId)
    if (existing) return existing
    if (!this.onBackgroundSessionActivity) return undefined
    const conn = this.conn
    const localSessionId = this.localSessionByAcpSession.get(acpSessionId)
    if (!conn || !localSessionId) return undefined
    const handle = this.onBackgroundSessionActivity({
      runtimeId: this.id,
      localSessionId,
      acpSessionId,
    })
    if (!handle) return undefined
    const st = this.getOrCreateBackgroundState(acpSessionId)
    st.inFlightParentToolIds.clear()
    st.retryScheduled = false
    st.compacting = false
    st.onIdleSettled = undefined
    this.clearBackgroundSettleTimer(acpSessionId)
    const entry = {
      localSessionId,
      runId: handle.runId,
      phase: 'unsolicited-background' as const,
      disallowUnattendedMode: handle.disallowUnattendedMode,
      finishBackground: handle.finish,
      conn,
      emit: handle.emit,
    }
    this.activeRunByAcpSession.set(acpSessionId, entry)
    this.activeSessionByRun.set(handle.runId, acpSessionId)
    this.activeConnByRun.set(handle.runId, conn)
    return entry
  }

  private finishUnsolicitedBackgroundRun(
    acpSessionId: string,
    reason: 'idle' | 'yielded' | 'cancelled' | 'error',
    error?: string
  ): void {
    const entry = this.activeRunByAcpSession.get(acpSessionId)
    if (!entry || entry.phase !== 'unsolicited-background') return
    this.clearBackgroundSettleTimer(acpSessionId)
    this.activeRunByAcpSession.delete(acpSessionId)
    this.activeSessionByRun.delete(entry.runId)
    this.activeConnByRun.delete(entry.runId)
    const prefix = `${acpSessionId}:`
    for (const key of Array.from(this.toolSnapshots.keys())) {
      if (key.startsWith(prefix)) this.toolSnapshots.delete(key)
    }
    const bg = this.sessionBackgroundStates.get(acpSessionId)
    if (bg) {
      bg.inFlightParentToolIds.clear()
      bg.retryScheduled = false
      bg.compacting = false
      bg.onIdleSettled = undefined
    }
    try {
      const maybePromise = entry.finishBackground?.(reason, error)
      if (maybePromise && typeof maybePromise.catch === 'function') {
        void maybePromise.catch(() => undefined)
      }
    } catch {
      // 忽略收尾回调异常
    }
  }

  private closeUntrackedChildRecordsForRun(acpSessionId: string, runId: string): void {
    const map = this.childSessionsByAcpSession.get(acpSessionId)
    const active = this.activeRunByAcpSession.get(acpSessionId)
    if (!map || !active) return
    const ts = Date.now()
    for (const rec of map.values()) {
      if (
        !rec.trackedLifecycle &&
        rec.emittedRunId === runId &&
        (rec.status === 'created' || rec.status === 'running')
      ) {
        rec.status = 'completed'
        active.emit({
          type: 'tool-result',
          sessionId: active.localSessionId,
          runId,
          step: 1,
          toolCallId: `acp-subagent:${rec.childSessionId}`,
          toolName: 'subagent',
          ok: true,
          result: rec.lastText.trim() || undefined,
          durationMs: Math.max(0, ts - rec.startedAt),
          ts,
        })
      }
    }
  }

  private async interruptBackgroundSession(
    acpSessionId: string,
    localSessionId: string,
    targetConn: AcpConnectionLike
  ): Promise<void> {
    const active = this.activeRunByAcpSession.get(acpSessionId)
    if (active) {
      if (active.interruptedBackground) return
      active.interruptedBackground = true
    }
    this.clearBackgroundSettleTimer(acpSessionId)
    const cwd = this.sessionCwdByAcpSession.get(acpSessionId)
    this.childSessionsByAcpSession.delete(acpSessionId)
    const bg = this.sessionBackgroundStates.get(acpSessionId)
    if (bg) {
      bg.inFlightParentToolIds.clear()
      bg.retryScheduled = false
      bg.compacting = false
      bg.onIdleSettled = undefined
    }
    if (supportsSessionCloseCap(this.initInfo)) {
      if (supportsSessionResumeCap(this.initInfo) && cwd) {
        this.resumableAcpSessionByLocal.set(localSessionId, { acpSessionId, cwd })
      }
      this.clearAcpSessionState(acpSessionId, localSessionId)
      await withTimeout(
        targetConn.request('session/close', { sessionId: acpSessionId }),
        ACP_CANCEL_NOTIFY_TIMEOUT_MS,
        'ACP session/close'
      ).catch(() => undefined)
      return
    }
    await withTimeout(
      targetConn.notify('session/cancel', { sessionId: acpSessionId }),
      ACP_CANCEL_NOTIFY_TIMEOUT_MS,
      'ACP session/cancel'
    ).catch(() => undefined)
  }

  yieldBackgroundContinuation(localSessionId: string): boolean {
    const acpSessionId = this.sessionMap.get(localSessionId)
    if (!acpSessionId) return false
    const active = this.activeRunByAcpSession.get(acpSessionId)
    if (!active || active.phase !== 'unsolicited-background') return false
    this.finishUnsolicitedBackgroundRun(acpSessionId, 'yielded')
    return true
  }

  private handleChildSessionUpdate(
    notification: OpenCodeChildSessionUpdate,
    fromDedicatedChannel = true
  ): void {
    const acpSessionId = notification.rootSessionId
    const childId = notification.childSessionId
    const isTerminalStatus =
      notification.type === 'status' &&
      (notification.status === 'completed' ||
        notification.status === 'interrupted' ||
        notification.status === 'failed')

    let active = this.activeRunByAcpSession.get(acpSessionId)
    if (!active && !isTerminalStatus) {
      active = this.tryAttachUnsolicitedBackgroundRun(acpSessionId)
    }

    let childMap = this.childSessionsByAcpSession.get(acpSessionId)
    if (!childMap) {
      childMap = new Map()
      this.childSessionsByAcpSession.set(acpSessionId, childMap)
    }

    const ts = Date.now()
    let rec = childMap.get(childId)
    if (!rec) {
      rec = {
        rootSessionId: acpSessionId,
        childSessionId: childId,
        parentSessionId: notification.parentSessionId,
        depth: notification.depth,
        title: notification.title,
        status: notification.status ?? 'running',
        trackedLifecycle: fromDedicatedChannel && notification.type === 'status',
        startedAt: ts,
        toolCount: 0,
        lastText: '',
        lastProgressTs: 0,
      }
      childMap.set(childId, rec)
    } else {
      if (notification.title) rec.title = notification.title
      if (notification.parentSessionId) rec.parentSessionId = notification.parentSessionId
      if (notification.depth !== undefined) rec.depth = notification.depth
      if (fromDedicatedChannel && notification.type === 'status') {
        rec.trackedLifecycle = true
      }
      if (notification.type === 'status' && notification.status) {
        rec.status = notification.status
      }
    }

    if (!active) {
      if (isTerminalStatus) {
        this.scheduleBackgroundSettleIfEligible(acpSessionId)
      }
      return
    }

    const toolCallId = `acp-subagent:${childId}`
    const title = rec.title || `子代理 ${childId.slice(-6)}`
    if (rec.emittedRunId !== active.runId) {
      rec.emittedRunId = active.runId
      active.emit({
        type: 'tool-call',
        sessionId: active.localSessionId,
        runId: active.runId,
        step: 1,
        toolCall: {
          id: toolCallId,
          name: 'subagent',
          source: 'acp',
          risk: 'read',
          kind: 'think',
          title,
          summary: title,
          args: {
            childSessionId: childId,
            title,
            ...(rec.depth !== undefined ? { depth: rec.depth } : {}),
          },
          status: 'running',
        },
        ts,
      })
    }

    if (notification.type === 'status' && notification.status) {
      if (
        notification.status === 'completed' ||
        notification.status === 'interrupted' ||
        notification.status === 'failed'
      ) {
        const ok = notification.status === 'completed'
        const clippedResult = rec.lastText.trim()
        const finalResult = ok
          ? clippedResult.length > 4000
            ? `${clippedResult.slice(0, 4000)}…`
            : clippedResult || undefined
          : undefined
        const errorText = ok
          ? undefined
          : notification.status === 'interrupted'
            ? '子代理已中断'
            : formatChildErrorText(notification.error)
        active.emit({
          type: 'tool-result',
          sessionId: active.localSessionId,
          runId: active.runId,
          step: 1,
          toolCallId,
          toolName: 'subagent',
          ok,
          ...(finalResult !== undefined ? { result: finalResult } : {}),
          ...(errorText !== undefined ? { error: errorText } : {}),
          durationMs: Math.max(0, ts - rec.startedAt),
          ts,
        })
      }
      this.touchBackgroundActivity(acpSessionId, 'child')
      return
    }

    if (notification.type === 'update' && notification.update) {
      const sub = notification.update
      if (sub.sessionUpdate === 'agent_message_chunk') {
        const text = extractChunkText(sub.content)
        if (text) {
          const combined = rec.lastText + text
          rec.lastText =
            combined.length > ACP_CHILD_LAST_TEXT_LIMIT
              ? combined.slice(-ACP_CHILD_LAST_TEXT_LIMIT)
              : combined
        }
      } else if (sub.sessionUpdate === 'tool_call' || sub.sessionUpdate === 'tool_call_update') {
        const isNewTool = sub.sessionUpdate === 'tool_call'
        if (isNewTool) rec.toolCount += 1
        const subStatus = (sub as { status?: string }).status
        if (isNewTool || subStatus === 'in_progress') {
          const subRec = sub as {
            name?: string
            title?: string
            kind?: string | null
            locations?: Array<{ path?: string }> | null
            rawInput?: unknown
          }
          const subName = subRec.name || subRec.title || 'tool'
          const meta = deriveToolCallMeta(subName, subRec.rawInput, {
            acpKind: subRec.kind,
            title: subRec.title,
            locations: subRec.locations,
          })
          const progressMsg = meta.summary ? `${subName}: ${meta.summary}` : subName
          const canEmit =
            progressMsg !== rec.lastProgressMessage &&
            (isNewTool || ts - rec.lastProgressTs >= ACP_CHILD_PROGRESS_THROTTLE_MS)
          if (canEmit) {
            rec.lastProgressMessage = progressMsg
            rec.lastProgressTs = ts
            active.emit({
              type: 'tool-progress',
              sessionId: active.localSessionId,
              runId: active.runId,
              toolCallId,
              toolName: 'subagent',
              message: progressMsg,
              ts,
            })
          }
        }
      }
      this.touchBackgroundActivity(acpSessionId, 'child')
    }
  }

  private recordEntityMapping(
    acpSessionId: string,
    entityId: string | undefined,
    localUserMessageId: string | undefined
  ): void {
    const cleanEntity = typeof entityId === 'string' ? entityId.trim() : ''
    const cleanLocal = typeof localUserMessageId === 'string' ? localUserMessageId.trim() : ''
    if (!cleanEntity || !cleanLocal) return
    let entityMap = this.entityToLocalUserMsgByAcpSession.get(acpSessionId)
    if (!entityMap) {
      entityMap = new Map<string, string>()
      this.entityToLocalUserMsgByAcpSession.set(acpSessionId, entityMap)
    }
    entityMap.set(cleanEntity, cleanLocal)
    const cursorMap = this.cursorsByAcpSession.get(acpSessionId)
    if (!cursorMap) return
    let changed = false
    for (const rec of cursorMap.values()) {
      const anchorEntityId = rec.anchor?.messageId ?? rec.anchor?.toolCallId
      if (anchorEntityId === cleanEntity && rec.localUserMessageId !== cleanLocal) {
        rec.localUserMessageId = cleanLocal
        changed = true
      }
    }
    if (changed) {
      const localSessionId = this.localSessionByAcpSession.get(acpSessionId)
      if (localSessionId) {
        this.onSessionCursorsChanged?.({ runtimeId: this.id, localSessionId, acpSessionId })
      }
    }
  }

  private pruneCursorsFrom(acpSessionId: string, cursorId: string): AcpSessionCursorRecord | undefined {
    const cursorMap = this.cursorsByAcpSession.get(acpSessionId)
    if (!cursorMap) return undefined
    const target = cursorMap.get(cursorId)
    if (!target) return undefined
    const inclusive = target.anchor?.position === 'before'
    for (const [id, rec] of Array.from(cursorMap.entries())) {
      if (inclusive ? rec.seq >= target.seq : rec.seq > target.seq) {
        cursorMap.delete(id)
      }
    }
    return target
  }

  private handleCursorUpdate(
    acpSessionId: string,
    rawUpdate: Record<string, unknown>,
    localSessionId?: string,
    activeLocalUserMessageId?: string
  ): void {
    const cursorId = typeof rawUpdate.cursorId === 'string' ? rawUpdate.cursorId.trim() : ''
    if (!cursorId) return
    let cursorMap = this.cursorsByAcpSession.get(acpSessionId)
    if (!cursorMap) {
      cursorMap = new Map<string, AcpSessionCursorRecord>()
      this.cursorsByAcpSession.set(acpSessionId, cursorMap)
    }
    const existing = cursorMap.get(cursorId)
    const rawAnchor =
      rawUpdate.anchor && typeof rawUpdate.anchor === 'object' && !Array.isArray(rawUpdate.anchor)
        ? (rawUpdate.anchor as Record<string, unknown>)
        : null

    let anchor = existing?.anchor
    if (!existing) {
      if (!rawAnchor || typeof rawAnchor.type !== 'string' || typeof rawAnchor.position !== 'string') {
        return
      }
      anchor = {
        type: rawAnchor.type,
        position: rawAnchor.position,
        ...(typeof rawAnchor.messageId === 'string' && rawAnchor.messageId.trim()
          ? { messageId: rawAnchor.messageId.trim() }
          : {}),
        ...(typeof rawAnchor.toolCallId === 'string' && rawAnchor.toolCallId.trim()
          ? { toolCallId: rawAnchor.toolCallId.trim() }
          : {}),
      }
    }

    let canFork = existing?.canFork ?? false
    let canRewind = existing?.canRewind ?? false
    if (Object.prototype.hasOwnProperty.call(rawUpdate, 'capabilities')) {
      const rawCaps = rawUpdate.capabilities
      if (rawCaps === null) {
        canFork = false
        canRewind = false
      } else if (rawCaps && typeof rawCaps === 'object' && !Array.isArray(rawCaps)) {
        const capRec = rawCaps as Record<string, unknown>
        canFork = isCapEnabled(capRec.fork)
        canRewind = isCapEnabled(capRec.rewind)
      }
    }

    const anchorEntityId = anchor?.messageId ?? anchor?.toolCallId
    const mappedLocalUserMsgId = anchorEntityId
      ? this.entityToLocalUserMsgByAcpSession.get(acpSessionId)?.get(anchorEntityId)
      : undefined
    const localUserMessageId =
      mappedLocalUserMsgId ?? existing?.localUserMessageId ?? (!existing ? activeLocalUserMessageId : undefined)

    const next: AcpSessionCursorRecord = {
      cursorId,
      seq: existing ? existing.seq : ++this.cursorSeq,
      ...(anchor ? { anchor } : {}),
      canFork,
      canRewind,
      ...(localUserMessageId ? { localUserMessageId } : {}),
    }
    cursorMap.set(cursorId, next)
    if (localSessionId) {
      this.onSessionCursorsChanged?.({ runtimeId: this.id, localSessionId, acpSessionId })
    }
  }

  private handleSessionRewound(
    acpSessionId: string,
    rawUpdate: Record<string, unknown>,
    localSessionId?: string
  ): void {
    const cursorId = typeof rawUpdate.cursorId === 'string' ? rawUpdate.cursorId.trim() : ''
    if (!cursorId) return
    const rewound = this.pruneCursorsFrom(acpSessionId, cursorId)
    const pending = this.pendingClientRewindByAcpSession.get(acpSessionId)
    if (pending && pending.cursorId === cursorId) {
      pending.sawNotification = true
      if (localSessionId) {
        this.onSessionCursorsChanged?.({ runtimeId: this.id, localSessionId, acpSessionId })
      }
      return
    }
    if (localSessionId) {
      this.onAgentInitiatedRewind?.({
        runtimeId: this.id,
        localSessionId,
        acpSessionId,
        cursorId,
        ...(rewound?.localUserMessageId ? { localUserMessageId: rewound.localUserMessageId } : {}),
        ...(rewound?.anchor?.type ? { anchorType: rewound.anchor.type } : {}),
        ...(rewound?.anchor?.position ? { anchorPosition: rewound.anchor.position } : {}),
      })
      this.onSessionCursorsChanged?.({ runtimeId: this.id, localSessionId, acpSessionId })
    }
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const update = notification.update
    let active = this.activeRunByAcpSession.get(notification.sessionId)
    const localSessionId =
      this.localSessionByAcpSession.get(notification.sessionId) ?? active?.localSessionId
    const updateKind = (update as { sessionUpdate?: unknown } | undefined)?.sessionUpdate
    if (updateKind === 'cursor_update') {
      this.handleCursorUpdate(
        notification.sessionId,
        update as unknown as Record<string, unknown>,
        localSessionId,
        active?.localUserMessageId
      )
      return
    }
    if (updateKind === 'session_rewound') {
      this.handleSessionRewound(
        notification.sessionId,
        update as unknown as Record<string, unknown>,
        localSessionId
      )
      return
    }
    // 智能体随时可能替换整个选项列表或切换模式（包括没有活跃运行任务时）。
    if (update?.sessionUpdate === 'config_option_update') {
      this.rememberConfigOptions(update, this.cachedAppliedModelId, {
        emitDiscovery: true,
        sessionIdForEvent: localSessionId,
        runIdForEvent: active?.runId,
        acpSessionId: notification.sessionId,
      })
    } else if (update?.sessionUpdate === 'current_mode_update') {
      const rawModeId = (update as { currentModeId?: unknown }).currentModeId
      const nextMode = typeof rawModeId === 'string' ? rawModeId.trim() : ''
      if (nextMode) {
        this.nativeModeByAcpSession.set(notification.sessionId, nextMode)
        if (this.suppressingModeUpdates.has(notification.sessionId)) {
          return
        }
        const autoAcceptCfg = this.getAutoAcceptConfig()
        let effectiveMode = nextMode
        if (autoAcceptCfg && this.autoAcceptByAcpSession.get(notification.sessionId) === true) {
          if (nextMode !== autoAcceptCfg.nativeMode) {
            this.autoAcceptByAcpSession.set(notification.sessionId, false)
            effectiveMode = nextMode
          } else {
            effectiveMode = autoAcceptCfg.mode.id
          }
        }
        this.cachedCurrentMode = effectiveMode
        this.lastAppliedModeBySession.set(notification.sessionId, effectiveMode)
        if (localSessionId) {
          this.onModeEvent?.({
            type: 'mode-updated',
            sessionId: localSessionId,
            ...(active?.runId ? { runId: active.runId } : {}),
            runtimeId: this.id,
            currentMode: effectiveMode,
            ...(this.cachedModes && this.cachedModes.length > 0
              ? { modes: this.cachedModes.map((m) => ({ ...m })) }
              : {}),
            ts: Date.now(),
          })
        }
        const snap = this.getDiscoverySnapshot()
        if (snap) this.onDiscoveryUpdate?.(snap)
      }
      return
    } else if (update?.sessionUpdate === 'session_info_update') {
      const meta = (update as { _meta?: unknown })._meta
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        const metaRec = meta as Record<string, unknown>
        if (Object.prototype.hasOwnProperty.call(metaRec, OPENCODE_RETRY_META_KEY)) {
          const retryVal = metaRec[OPENCODE_RETRY_META_KEY]
          const bg = this.getOrCreateBackgroundState(notification.sessionId)
          if (retryVal && typeof retryVal === 'object') {
            bg.retryScheduled = true
            this.touchBackgroundActivity(notification.sessionId, 'info')
          } else if (retryVal === null) {
            bg.retryScheduled = false
            this.scheduleBackgroundSettleIfEligible(notification.sessionId)
          }
        }
        if (Object.prototype.hasOwnProperty.call(metaRec, OPENCODE_COMPACTION_META_KEY)) {
          const compVal = metaRec[OPENCODE_COMPACTION_META_KEY]
          if (compVal && typeof compVal === 'object') {
            const status = (compVal as { status?: unknown }).status
            const bg = this.getOrCreateBackgroundState(notification.sessionId)
            if (status === 'started') {
              bg.compacting = true
              this.touchBackgroundActivity(notification.sessionId, 'info')
            } else if (status === 'completed' || status === 'failed') {
              bg.compacting = false
              this.scheduleBackgroundSettleIfEligible(notification.sessionId)
            }
          }
        }
      }
      return
    }

    const childMeta = extractOpenCodeChildMeta(update)
    if (childMeta) {
      this.handleChildSessionUpdate(
        {
          rootSessionId: notification.sessionId,
          childSessionId: childMeta.id,
          parentSessionId: childMeta.parentID,
          depth: childMeta.depth,
          title: childMeta.title,
          type: 'update',
          update,
        },
        false
      )
      return
    }

    if (!active) {
      if (
        update?.sessionUpdate === 'agent_message_chunk' ||
        update?.sessionUpdate === 'agent_thought_chunk' ||
        update?.sessionUpdate === 'tool_call' ||
        update?.sessionUpdate === 'tool_call_update' ||
        update?.sessionUpdate === 'plan'
      ) {
        active = this.tryAttachUnsolicitedBackgroundRun(notification.sessionId)
      }
      if (!active) return
    }
    const ts = Date.now()

    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        const msgId = (update as { messageId?: unknown }).messageId
        if (typeof msgId === 'string') {
          this.recordEntityMapping(notification.sessionId, msgId, active.localUserMessageId)
        }
        break
      }
      case 'agent_message_chunk': {
        const msgId = (update as { messageId?: unknown }).messageId
        if (typeof msgId === 'string') {
          this.recordEntityMapping(notification.sessionId, msgId, active.localUserMessageId)
        }
        let text = extractChunkText(update.content)
        if (text) {
          const bg = this.getOrCreateBackgroundState(notification.sessionId)
          bg.retryScheduled = false
          if (active.needsParagraphBreakBeforeNextText) {
            active.needsParagraphBreakBeforeNextText = false
            if (!text.startsWith('\n')) {
              text = `\n\n${text}`
            }
          }
          active.emit({
            type: 'text-delta',
            sessionId: active.localSessionId,
            runId: active.runId,
            delta: text,
            ts,
          })
          this.touchBackgroundActivity(notification.sessionId, 'text')
        }
        break
      }
      case 'agent_thought_chunk': {
        const msgId = (update as { messageId?: unknown }).messageId
        if (typeof msgId === 'string') {
          this.recordEntityMapping(notification.sessionId, msgId, active.localUserMessageId)
        }
        const text = extractChunkText(update.content)
        if (text) {
          const bg = this.getOrCreateBackgroundState(notification.sessionId)
          bg.retryScheduled = false
          active.needsParagraphBreakBeforeNextText = false
          active.emit({
            type: 'reasoning-delta',
            sessionId: active.localSessionId,
            runId: active.runId,
            delta: text,
            ts,
          })
          this.touchBackgroundActivity(notification.sessionId, 'thought')
        }
        break
      }
      case 'tool_call': {
        this.recordEntityMapping(notification.sessionId, update.toolCallId, active.localUserMessageId)
        const bg = this.getOrCreateBackgroundState(notification.sessionId)
        bg.retryScheduled = false
        active.needsParagraphBreakBeforeNextText = false
        bg.inFlightParentToolIds.add(update.toolCallId)
        const snapKey = `${notification.sessionId}:${update.toolCallId}`
        const prev = this.toolSnapshots.get(snapKey)
        const nextRawInput =
          update.rawInput !== undefined && !(isEmptyRecord(update.rawInput) && prev?.rawInput !== undefined && !isEmptyRecord(prev.rawInput))
            ? update.rawInput
            : prev?.rawInput
        const snapshot: AcpToolSnapshot = {
          toolCallId: update.toolCallId,
          name: update.name || prev?.name || update.title || 'acp.tool',
          title: update.title || prev?.title,
          kind: update.kind ?? prev?.kind ?? null,
          locations:
            Array.isArray(update.locations) && update.locations.length > 0
              ? update.locations
              : (prev?.locations ?? null),
          rawInput: nextRawInput,
          rawOutput: update.rawOutput !== undefined ? update.rawOutput : prev?.rawOutput,
          content: update.content !== undefined ? update.content : prev?.content,
          startedAt: prev?.startedAt ?? ts,
        }
        this.toolSnapshots.set(snapKey, snapshot)
        const meta = deriveToolCallMeta(snapshot.name, snapshot.rawInput, {
          acpKind: snapshot.kind,
          title: snapshot.title,
          locations: snapshot.locations,
        })
        const detail = this.resolveSnapshotDetail(snapshot, meta.kind)
        const tc: AgentToolCallRecord = {
          id: snapshot.toolCallId,
          name: snapshot.name,
          source: 'acp',
          risk: riskFromToolKind(meta.kind),
          kind: meta.kind,
          ...(snapshot.title ? { title: snapshot.title } : {}),
          ...(meta.summary ? { summary: meta.summary } : {}),
          ...(detail ? { detail } : {}),
          ...(snapshot.locations?.length ? { locations: snapshot.locations } : {}),
          args: snapshot.rawInput ?? (snapshot.title ? { title: snapshot.title } : {}),
          status: 'running',
        }
        active.emit({
          type: 'tool-call',
          sessionId: active.localSessionId,
          runId: active.runId,
          step: 1,
          toolCall: tc,
          ts,
        })
        this.touchBackgroundActivity(notification.sessionId, 'tool-start')
        break
      }
      case 'tool_call_update': {
        this.recordEntityMapping(notification.sessionId, update.toolCallId, active.localUserMessageId)
        const snapKey = `${notification.sessionId}:${update.toolCallId}`
        const prev = this.toolSnapshots.get(snapKey)
        const nextRawInput =
          update.rawInput !== undefined && !(isEmptyRecord(update.rawInput) && prev?.rawInput !== undefined && !isEmptyRecord(prev.rawInput))
            ? update.rawInput
            : prev?.rawInput
        const hasMetaUpdate = Boolean(
          update.name ||
            update.title ||
            update.kind ||
            (Array.isArray(update.locations) && update.locations.length > 0) ||
            (update.rawInput !== undefined && !isEmptyRecord(update.rawInput)) ||
            update.content !== undefined
        )
        const snapshot: AcpToolSnapshot = {
          toolCallId: update.toolCallId,
          name: update.name || prev?.name || update.title || 'acp.tool',
          title: update.title || prev?.title,
          kind: update.kind ?? prev?.kind ?? null,
          locations:
            Array.isArray(update.locations) && update.locations.length > 0
              ? update.locations
              : (prev?.locations ?? null),
          rawInput: nextRawInput,
          rawOutput: update.rawOutput !== undefined ? update.rawOutput : prev?.rawOutput,
          content: update.content !== undefined ? update.content : prev?.content,
          startedAt: prev?.startedAt ?? ts,
        }
        this.toolSnapshots.set(snapKey, snapshot)

        const status = update.status
        const isTerminalStatus = status === 'completed' || status === 'failed'
        const bg = this.getOrCreateBackgroundState(notification.sessionId)
        if (isTerminalStatus) {
          bg.inFlightParentToolIds.delete(update.toolCallId)
        } else {
          bg.inFlightParentToolIds.add(update.toolCallId)
        }
        const meta = deriveToolCallMeta(snapshot.name, snapshot.rawInput, {
          acpKind: snapshot.kind,
          title: snapshot.title,
          locations: snapshot.locations,
        })
        // 仅在存在元数据更新或到达终态时才计算 detail，避免流式中间帧反复重算并广播大型快照
        const detail =
          hasMetaUpdate || isTerminalStatus
            ? this.resolveSnapshotDetail(snapshot, meta.kind)
            : undefined
        if (hasMetaUpdate) {
          active.emit({
            type: 'tool-call',
            sessionId: active.localSessionId,
            runId: active.runId,
            step: 1,
            toolCall: {
              id: snapshot.toolCallId,
              name: snapshot.name,
              source: 'acp',
              risk: riskFromToolKind(meta.kind),
              kind: meta.kind,
              ...(snapshot.title ? { title: snapshot.title } : {}),
              ...(meta.summary ? { summary: meta.summary } : {}),
              ...(detail ? { detail } : {}),
              ...(snapshot.locations?.length ? { locations: snapshot.locations } : {}),
              args: snapshot.rawInput ?? (snapshot.title ? { title: snapshot.title } : {}),
              status: 'running',
            },
            ts,
          })
        }

        const updateSummary = summarizeToolContent(update.content)
        if (isTerminalStatus) {
          const fullSummary = summarizeToolContent(snapshot.content)
          const durationMs = Math.max(0, ts - snapshot.startedAt)
          this.toolSnapshots.delete(snapKey)
          let finalResult: unknown =
            status === 'completed' ? (snapshot.rawOutput ?? (fullSummary || undefined)) : undefined
          if (typeof finalResult === 'string' && finalResult.length > 32_768) {
            finalResult = `${finalResult.slice(0, 32_768)}\n…[ACP 工具输出已截断，共 ${finalResult.length} 字符]`
          }
          active.emit({
            type: 'tool-result',
            sessionId: active.localSessionId,
            runId: active.runId,
            step: 1,
            toolCallId: update.toolCallId,
            toolName: snapshot.name,
            ok: status === 'completed',
            result: finalResult,
            error: status === 'failed' ? (fullSummary || 'ACP 工具执行失败') : undefined,
            ...(detail ? { detail } : {}),
            durationMs,
            ts,
          })
          this.touchBackgroundActivity(notification.sessionId, 'tool-end')
        } else {
          if (updateSummary) {
            active.emit({
              type: 'tool-progress',
              sessionId: active.localSessionId,
              runId: active.runId,
              toolCallId: update.toolCallId,
              toolName: snapshot.name,
              message: updateSummary,
              ts,
            })
          }
          this.touchBackgroundActivity(notification.sessionId, 'tool-start')
        }
        break
      }
      case 'plan': {
        const steps = extractPlanSteps(update)
        if (steps.length > 0) {
          active.emit({
            type: 'tool-call',
            sessionId: active.localSessionId,
            runId: active.runId,
            step: 1,
            toolCall: {
              id: `acp-plan-${active.runId}`,
              name: 'plan',
              source: 'acp',
              risk: 'read',
              kind: 'plan',
              title: '执行计划',
              detail: { type: 'plan', steps },
              args: { entries: steps },
              status: steps.every((s) => s.status === 'completed') ? 'ok' : 'running',
            },
            ts,
          })
        }
        break
      }
      case 'usage_update': {
        const u = update as unknown as {
          used?: number
          size?: number
          cost?: { amount?: number } | null
          inputTokens?: number
          outputTokens?: number
          cachedReadTokens?: number
        }
        active.emit({
          type: 'usage-updated',
          sessionId: active.localSessionId,
          runId: active.runId,
          runtimeId: this.id,
          usage: {
            ...(typeof u.used === 'number' ? { contextUsedTokens: u.used } : {}),
            ...(typeof u.size === 'number' ? { contextMaxTokens: u.size } : {}),
            ...(typeof u.cost?.amount === 'number' ? { costUsd: u.cost.amount } : {}),
            ...(typeof u.inputTokens === 'number' ? { inputTokens: u.inputTokens } : {}),
            ...(typeof u.outputTokens === 'number' ? { outputTokens: u.outputTokens } : {}),
            ...(typeof u.cachedReadTokens === 'number' ? { cachedInputTokens: u.cachedReadTokens } : {}),
            updatedAt: ts,
          },
          ts,
        })
        break
      }
      case 'available_commands_update': {
        const rawCmds = Array.isArray(update.availableCommands) ? update.availableCommands : []
        const parsed: AgentSlashCommand[] = rawCmds
          .filter((c) => typeof c?.name === 'string' && c.name.trim().length > 0)
          .map((c) => ({
            name: c.name.trim(),
            description: c.description || '',
            argumentHint: c.input?.hint || '',
            source: 'provider',
            kind: 'command',
            execution: 'insert',
          }))
        this.cachedSlashCommands = parsed
        active.emit({
          type: 'commands-updated',
          runtimeId: this.id,
          sessionId: active.localSessionId,
          runId: active.runId,
          commands: parsed,
          ts,
        })
        break
      }
      default:
        break
    }
  }

  private resolveSnapshotDetail(snapshot: AcpToolSnapshot, kind: ToolCallKind) {
    let detail = buildToolCallDetail({
      name: snapshot.name,
      kind,
      args: snapshot.rawInput,
      result: snapshot.rawOutput,
      content: snapshot.content,
      locations: snapshot.locations,
    })
    if (Array.isArray(snapshot.content) && this.conn?.getTerminalOutput) {
      for (const item of snapshot.content) {
        if (item && typeof item === 'object' && (item as { type?: string }).type === 'terminal') {
          const termId = (item as { terminalId?: string }).terminalId
          const termInfo = termId ? this.conn.getTerminalOutput(termId) : undefined
          if (termInfo) {
            detail = {
              type: 'shell',
              command:
                detail?.type === 'shell'
                  ? detail.command
                  : snapshot.title || snapshot.name,
              output: termInfo.output,
              exitCode: termInfo.exitCode ?? null,
            }
            break
          }
        }
      }
    }
    return detail
  }

  private async handleElicitationRequest(
    req: CreateElicitationRequest
  ): Promise<CreateElicitationResponse> {
    const sessionId = (req as { sessionId?: string }).sessionId
    let active = sessionId ? this.activeRunByAcpSession.get(sessionId) : undefined
    if (!active && sessionId) {
      active = this.tryAttachUnsolicitedBackgroundRun(sessionId)
    }
    if (!active || !this.questionBridge) {
      return { action: 'decline' }
    }
    const mode = req.mode === 'url' ? 'url' : 'form'
    const url = mode === 'url' ? (req as { url?: string }).url : undefined
    const fields = mode === 'form' ? parseElicitationFields(req) : []
    const bg = sessionId ? this.getOrCreateBackgroundState(sessionId) : null
    if (bg && sessionId) {
      bg.pendingInteractions += 1
      this.clearBackgroundSettleTimer(sessionId)
    }
    let answer: AgentQuestionResponse
    try {
      answer = await this.questionBridge({
        runtimeId: this.id,
        sessionId: active.localSessionId,
        runId: active.runId,
        message: req.message || '智能体需要你的输入以继续执行',
        mode,
        url,
        fields,
      })
    } finally {
      if (bg && sessionId) {
        bg.pendingInteractions = Math.max(0, bg.pendingInteractions - 1)
        this.scheduleBackgroundSettleIfEligible(sessionId)
      }
    }
    if (answer.action === 'accept') {
      return {
        action: 'accept',
        ...(answer.content
          ? { content: normalizeQuestionValuesForSubmit(fields, answer.content) }
          : {}),
      }
    }
    return { action: answer.action }
  }

  private async handlePermissionRequest(
    req: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    let active = this.activeRunByAcpSession.get(req.sessionId)
    if (!active) {
      active = this.tryAttachUnsolicitedBackgroundRun(req.sessionId)
    }
    if (!active) {
      return { outcome: { outcome: 'cancelled' } }
    }
    const autoAcceptCfg = this.getAutoAcceptConfig()
    const unambiguousAllowOnce = findUnambiguousAllowOnce(req.options)
    if (
      autoAcceptCfg &&
      !active.disallowUnattendedMode &&
      this.autoAcceptByAcpSession.get(req.sessionId) === true &&
      this.nativeModeByAcpSession.get(req.sessionId) === autoAcceptCfg.nativeMode &&
      unambiguousAllowOnce
    ) {
      return { outcome: { outcome: 'selected', optionId: unambiguousAllowOnce.optionId } }
    }
    if (!this.permissionBridge) {
      return { outcome: { outcome: 'cancelled' } }
    }
    // dsh-acp 仅在 permission 请求中传 { toolCall: { toolCallId } }，需回查先期 tool_call 快照
    const snap = this.toolSnapshots.get(`${req.sessionId}:${req.toolCall.toolCallId}`)
    const toolName =
      req.toolCall.name ||
      req.toolCall.title ||
      snap?.name ||
      snap?.title ||
      'acp.permission'
    const rawInput =
      req.toolCall.rawInput !== undefined && !isEmptyRecord(req.toolCall.rawInput)
        ? req.toolCall.rawInput
        : (snap?.rawInput ??
            (req.toolCall.title || snap?.title
              ? { title: req.toolCall.title || snap?.title }
              : {}))
    const meta = deriveToolCallMeta(toolName, rawInput, {
      acpKind: req.toolCall.kind ?? snap?.kind,
      title: req.toolCall.title || snap?.title,
      locations: req.toolCall.locations ?? snap?.locations,
    })
    const summary = meta.summary
      ? `${toolName}: ${meta.summary}`
      : (req.toolCall.title || snap?.title || toolName)
    let pendingSet: Set<string> | undefined
    const toolCallId = req.toolCall.toolCallId
    if (unambiguousAllowOnce && toolCallId) {
      pendingSet = this.pendingAutoApprovableToolCalls.get(req.sessionId)
      if (!pendingSet) {
        pendingSet = new Set<string>()
        this.pendingAutoApprovableToolCalls.set(req.sessionId, pendingSet)
      }
      pendingSet.add(toolCallId)
    }
    const bg = this.getOrCreateBackgroundState(req.sessionId)
    bg.pendingInteractions += 1
    this.clearBackgroundSettleTimer(req.sessionId)
    let decision: AgentApprovalDecision | 'cancelled'
    try {
      decision = await this.permissionBridge({
        runtimeId: this.id,
        sessionId: active.localSessionId,
        runId: active.runId,
        toolCallId,
        toolName,
        args: rawInput,
        summary,
      })
    } finally {
      bg.pendingInteractions = Math.max(0, bg.pendingInteractions - 1)
      this.scheduleBackgroundSettleIfEligible(req.sessionId)
      if (pendingSet && toolCallId) {
        pendingSet.delete(toolCallId)
        if (pendingSet.size === 0 && this.pendingAutoApprovableToolCalls.get(req.sessionId) === pendingSet) {
          this.pendingAutoApprovableToolCalls.delete(req.sessionId)
        }
      }
    }
    if (decision === 'cancelled') {
      return { outcome: { outcome: 'cancelled' } }
    }
    if (decision === 'deny') {
      const rejectOpt =
        req.options.find((o) => o.kind === 'reject_once') ??
        req.options.find((o) => o.kind === 'reject_always')
      if (rejectOpt) {
        return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
      }
      return { outcome: { outcome: 'cancelled' } }
    }
    const allowOpt =
      req.options.find((o) => o.kind === 'allow_once') ??
      req.options.find((o) => o.kind === 'allow_always') ??
      req.options[0]
    if (allowOpt) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }

  private clearAcpSessionState(acpSessionId: string, localSessionId?: string): void {
    const mappedLocal = localSessionId ?? this.localSessionByAcpSession.get(acpSessionId)
    if (mappedLocal && this.sessionMap.get(mappedLocal) === acpSessionId) {
      this.sessionMap.delete(mappedLocal)
      this.sessionMcpTools.delete(mappedLocal)
    }
    this.localSessionByAcpSession.delete(acpSessionId)
    this.lastAppliedReasoningBySession.delete(acpSessionId)
    this.lastAppliedModeBySession.delete(acpSessionId)
    this.autoAcceptByAcpSession.delete(acpSessionId)
    this.nativeModeByAcpSession.delete(acpSessionId)
    this.pendingAutoApprovableToolCalls.delete(acpSessionId)
    this.suppressingModeUpdates.delete(acpSessionId)
    this.clearBackgroundSettleTimer(acpSessionId)
    this.sessionBackgroundStates.delete(acpSessionId)
    this.childSessionsByAcpSession.delete(acpSessionId)
    this.sessionCwdByAcpSession.delete(acpSessionId)
    this.cursorsByAcpSession.delete(acpSessionId)
    this.entityToLocalUserMsgByAcpSession.delete(acpSessionId)
    this.pendingClientRewindByAcpSession.delete(acpSessionId)
  }

  private handleConnectionExited(
    conn: AcpConnectionLike,
    code: number | null,
    signal: NodeJS.Signals | null
  ): void {
    if (this.conn === conn) {
      for (const acpId of this.sessionBackgroundStates.keys()) {
        this.clearBackgroundSettleTimer(acpId)
      }
      this.conn = null
      this.initInfo = null
      this.sessionMap.clear()
      this.localSessionByAcpSession.clear()
      this.sessionMcpTools.clear()
      this.lastAppliedReasoningBySession.clear()
      this.lastAppliedModeBySession.clear()
      this.autoAcceptByAcpSession.clear()
      this.nativeModeByAcpSession.clear()
      this.pendingAutoApprovableToolCalls.clear()
      this.suppressingModeUpdates.clear()
      this.sessionBackgroundStates.clear()
      this.childSessionsByAcpSession.clear()
      this.sessionCwdByAcpSession.clear()
      this.resumableAcpSessionByLocal.clear()
      this.cursorsByAcpSession.clear()
      this.entityToLocalUserMsgByAcpSession.clear()
      this.pendingClientRewindByAcpSession.clear()
    }
    const affectedRuns = Array.from(this.activeRunByAcpSession.entries()).filter(
      ([, entry]) => entry.conn === conn
    )
    if (affectedRuns.length > 0) {
      const exitErr = new Error(
        `ACP 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`
      )
      const timer = setTimeout(() => {
        for (const [acpSessionId, entry] of affectedRuns) {
          if (this.activeRunByAcpSession.get(acpSessionId) === entry) {
            if (entry.phase === 'unsolicited-background') {
              this.finishUnsolicitedBackgroundRun(acpSessionId, 'error', exitErr.message)
            } else {
              entry.onConnExit?.(exitErr)
            }
          }
        }
      }, this.exitGraceMs)
      timer.unref?.()
    }
  }

  private async ensureConnection(): Promise<AcpConnectionLike> {
    if (this.conn) return this.conn
    if (this.connectPromise) return this.connectPromise

    this.connectPromise = (async () => {
      const conn = await this.connectionFactory(this.id, this.config, {
        onSessionUpdate: (n) => this.handleSessionUpdate(n),
        onChildSessionUpdate: (n) => this.handleChildSessionUpdate(n, true),
        onPermissionRequest: (r) => this.handlePermissionRequest(r),
        onElicitationRequest: (r) => this.handleElicitationRequest(r),
      })
      conn.onExit?.((code, signal) => {
        this.handleConnectionExited(conn, code, signal)
      })
      try {
        this.initInfo = await withTimeout(
          conn.request<InitializeResponse>('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: ACP_CLIENT_CAPABILITIES,
          }),
          ACP_HANDSHAKE_TIMEOUT_MS,
          `ACP initialize (${this.id})`
        )
        this.recordInitCapabilities(this.initInfo)
        this.conn = conn
        return conn
      } catch (err) {
        const detailed = attachStderrDetail(err, conn)
        conn.close()
        throw detailed
      } finally {
        this.connectPromise = null
      }
    })()

    return this.connectPromise
  }

  async testConnection(): Promise<AcpTestResult> {
    if (!this.config.command?.trim()) {
      return { ok: false, error: '请先填写启动命令 (command)' }
    }
    if (this.conn && this.initInfo) {
      return {
        ok: true,
        agentName: this.initInfo.agentInfo?.name ?? this.label,
        agentVersion: this.initInfo.agentInfo?.version,
        protocolVersion: Number(this.initInfo.protocolVersion),
      }
    }
    let probe: AcpConnectionLike | null = null
    try {
      probe = await this.connectionFactory(this.id, this.config, {
        onSessionUpdate: () => undefined,
        onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      })
      const init = await withTimeout(
        probe.request<InitializeResponse>('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: ACP_CLIENT_CAPABILITIES,
        }),
        ACP_HANDSHAKE_TIMEOUT_MS,
        `ACP 握手 (${this.id})`
      )
      this.recordInitCapabilities(init)
      return {
        ok: true,
        agentName: init.agentInfo?.name ?? this.label,
        agentVersion: init.agentInfo?.version,
        protocolVersion: Number(init.protocolVersion),
      }
    } catch (err) {
      const detailed = attachStderrDetail(err, probe)
      return {
        ok: false,
        error: detailed.message,
      }
    } finally {
      probe?.close()
    }
  }

  /**
   * 列出智能体支持的模型以及当前会话模型的思考等级。
   * 指定 `modelId` 时返回该模型上报的列表：由于智能体按会话通告思考等级，
   * 因此会先将该模型应用到一个临时探测会话上。
   */
  async listModels(opts?: { refresh?: boolean; modelId?: string }): Promise<ProviderModelsResponse> {
    const wantedModel = opts?.modelId && opts.modelId !== 'default' ? opts.modelId : undefined
    const cacheValid =
      !opts?.refresh && this.cachedModels !== null && this.cachedModels.length > 0
    const cloneReasoningByModel = () =>
      Object.keys(this.cachedReasoningByModel).length > 0
        ? Object.fromEntries(
            Object.entries(this.cachedReasoningByModel).map(([k, v]) => [
              k,
              {
                options: v.options.map((r) => ({ ...r })),
                ...(v.current !== undefined ? { current: v.current } : {}),
              },
            ])
          )
        : undefined
    if (cacheValid) {
      const hasModelEntry = Boolean(
        wantedModel && Object.prototype.hasOwnProperty.call(this.cachedReasoningByModel, wantedModel)
      )
      const modelReasoning = hasModelEntry ? this.cachedReasoningByModel[wantedModel!] : undefined
      const reasoningOptions = hasModelEntry
        ? modelReasoning!.options
        : this.cachedReasoningOptions
      const currentReasoning = hasModelEntry
        ? modelReasoning!.current
        : this.cachedCurrentReasoning
      const reasoningByModel = cloneReasoningByModel()
      return {
        models: this.cachedModels!,
        source: 'acp',
        ...(this.cachedCurrentModel !== undefined ? { currentModel: this.cachedCurrentModel } : {}),
        ...(this.cachedModes && this.cachedModes.length > 0
          ? {
              modes: this.cachedModes,
              ...(this.cachedCurrentMode !== undefined ? { currentMode: this.cachedCurrentMode } : {}),
            }
          : {}),
        ...(reasoningOptions && reasoningOptions.length > 0
          ? {
              reasoningOptions,
              currentReasoning,
            }
          : {}),
        ...(reasoningByModel ? { reasoningByModel } : {}),
        cached: true,
      }
    }
    if (!this.config.command?.trim()) {
      return {
        models: FALLBACK_ACP_MODELS,
        source: 'catalog',
        error: '缺少启动命令 (command)',
      }
    }

    const cwd = resolveAbsoluteCwd(this.config.cwd)
    const prevCachedMode = this.cachedCurrentMode
    let probe: AcpConnectionLike | null = null
    let probeInit: InitializeResponse | null = null
    let targetConn: AcpConnectionLike | null = null
    let createdSessionId: string | undefined
    try {
      targetConn = this.conn
        ? this.conn
        : (probe = await this.connectionFactory(this.id, this.config, {
            onSessionUpdate: () => undefined,
            onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
          }))
      if (probe) {
        probeInit = await withTimeout(
          probe.request<InitializeResponse>('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: ACP_CLIENT_CAPABILITIES,
          }),
          ACP_HANDSHAKE_TIMEOUT_MS,
          `ACP initialize (${this.id})`
        )
        this.recordInitCapabilities(probeInit)
      }
      const created = await withTimeout(
        targetConn.request<NewSessionResponse>('session/new', {
          cwd,
          mcpServers: [],
        }),
        ACP_HANDSHAKE_TIMEOUT_MS,
        `ACP session/new (${this.id})`
      )
      const activeInit = probe ? probeInit : this.initInfo
      createdSessionId = created.sessionId
      const initial = this.rememberConfigOptions(created, undefined, { initInfo: activeInit })
      let models = initial.models.length > 0 ? initial.models : (this.cachedModels ?? [])
      let currentModel = initial.currentModel ?? this.cachedCurrentModel
      let modes = this.cachedModes ?? initial.modes
      let currentMode = this.cachedCurrentMode ?? initial.currentMode
      let reasoningOptions = initial.reasoningOptions
      let currentReasoning = initial.currentReasoning

      // 默认仅按需惰性探测当前/目标单个模型，避免启动时对全部 ~24 个模型串行调用 set_config_option；
      // 仅在用户显式点击刷新（opts.refresh === true）且未指定单模型时才执行全量探测。
      const shouldProbeAllModels =
        Boolean(opts?.refresh) &&
        this.isAntigravityRuntime(activeInit) &&
        this.supportsConfigOptions &&
        models.length > 1 &&
        !wantedModel
      let lastProbedModel = initial.currentModel
      if (shouldProbeAllModels) {
        const deadline = Date.now() + PER_MODEL_PROBE_BUDGET_MS
        for (const candidate of models.slice(0, MAX_PER_MODEL_REASONING_PROBE)) {
          if (candidate.id === initial.currentModel) continue
          const remainingMs = deadline - Date.now()
          if (remainingMs <= 0) break
          const stepTimeout = Math.min(PER_MODEL_PROBE_STEP_TIMEOUT_MS, Math.max(1000, remainingMs))
          const updated = await withTimeout(
            targetConn.request<unknown>('session/set_config_option', {
              sessionId: created.sessionId,
              configId: initial.modelConfigId,
              value: candidate.id,
            }),
            stepTimeout,
            `ACP session/set_config_option (${this.id}:${candidate.id})`
          ).catch(() => null)
          if (updated) {
            lastProbedModel = candidate.id
            const after = this.rememberConfigOptions(updated, candidate.id, { initInfo: activeInit })
            if (after.models.length > 0) models = after.models
            if (this.cachedModes && this.cachedModes.length > 0) modes = this.cachedModes
          }
        }
      }

      const alignModel = wantedModel ?? initial.currentModel
      const needSingleProbe = Boolean(
        wantedModel &&
          models.length > 0 &&
          (!shouldProbeAllModels ||
            !Object.prototype.hasOwnProperty.call(this.cachedReasoningByModel, wantedModel))
      )
      const needRestoreModel = Boolean(
        shouldProbeAllModels && alignModel && lastProbedModel && lastProbedModel !== alignModel
      )
      if (needSingleProbe || needRestoreModel) {
        const targetModelId = needSingleProbe ? wantedModel! : alignModel!
        const updated = await withTimeout(
          targetConn.request<unknown>('session/set_config_option', {
            sessionId: created.sessionId,
            configId: initial.modelConfigId,
            value: targetModelId,
          }),
          needSingleProbe ? ACP_HANDSHAKE_TIMEOUT_MS : PER_MODEL_PROBE_STEP_TIMEOUT_MS,
          `ACP session/set_config_option (${this.id})`
        ).catch(() => null)
        if (updated) {
          const after = this.rememberConfigOptions(updated, targetModelId, { initInfo: activeInit })
          if (after.models.length > 0) models = after.models
          if (after.currentModel !== undefined) currentModel = after.currentModel
          if (this.cachedModes && this.cachedModes.length > 0) modes = this.cachedModes
          if (this.cachedCurrentMode !== undefined) currentMode = this.cachedCurrentMode
          if (Array.isArray((updated as { configOptions?: unknown }).configOptions)) {
            reasoningOptions = after.reasoningOptions
            currentReasoning = after.currentReasoning
          }
        }
      }

      if (
        shouldProbeAllModels &&
        alignModel &&
        Object.prototype.hasOwnProperty.call(this.cachedReasoningByModel, alignModel)
      ) {
        const alignedSnap = this.cachedReasoningByModel[alignModel]
        reasoningOptions = alignedSnap.options.map((r) => ({ ...r }))
        currentReasoning = alignedSnap.current
        this.cachedReasoningOptions =
          alignedSnap.options.length > 0 ? alignedSnap.options.map((r) => ({ ...r })) : null
        this.cachedCurrentReasoning =
          alignedSnap.options.length > 0 ? alignedSnap.current : undefined
        this.cachedAppliedModelId = alignModel
        if (!wantedModel) currentModel = alignModel
      }
      if (prevCachedMode && modes.some((m) => m.id === prevCachedMode)) {
        this.cachedCurrentMode = prevCachedMode
        currentMode = prevCachedMode
      }
      const reasoning =
        reasoningOptions.length > 0
          ? {
              reasoningOptions,
              currentReasoning,
            }
          : {}
      const modePayload =
        modes.length > 0
          ? {
              modes,
              ...(currentMode !== undefined ? { currentMode } : {}),
            }
          : {}
      const reasoningByModel = cloneReasoningByModel()
      if (models.length > 0 || modes.length > 0) {
        // 即使智能体仅返回旧版 models.availableModels 或 set_config_option 返回空，也记录已探测的模型避免重复拉起进程
        this.cachedAppliedModelId = shouldProbeAllModels ? alignModel : wantedModel
        return {
          models: models.length > 0 ? models : FALLBACK_ACP_MODELS,
          source: models.length > 0 ? 'acp' : 'catalog',
          ...(currentModel !== undefined ? { currentModel } : {}),
          ...modePayload,
          ...reasoning,
          ...(reasoningByModel ? { reasoningByModel } : {}),
        }
      }
      return {
        models: FALLBACK_ACP_MODELS,
        source: 'catalog',
        ...modePayload,
        ...reasoning,
        ...(reasoningByModel ? { reasoningByModel } : {}),
      }
    } catch (err) {
      const detailed = attachStderrDetail(err, probe ?? targetConn)
      return {
        models: this.cachedModels && this.cachedModels.length > 0 ? this.cachedModels : FALLBACK_ACP_MODELS,
        source: this.cachedModels && this.cachedModels.length > 0 ? 'acp' : 'catalog',
        ...(this.cachedCurrentModel !== undefined ? { currentModel: this.cachedCurrentModel } : {}),
        ...(this.cachedModes && this.cachedModes.length > 0
          ? {
              modes: this.cachedModes,
              ...(this.cachedCurrentMode !== undefined ? { currentMode: this.cachedCurrentMode } : {}),
            }
          : {}),
        ...(this.cachedReasoningOptions && this.cachedReasoningOptions.length > 0
          ? {
              reasoningOptions: this.cachedReasoningOptions,
              currentReasoning: this.cachedCurrentReasoning,
            }
          : {}),
        error: detailed.message,
      }
    } finally {
      if (createdSessionId && targetConn) {
        const canClose = supportsSessionCloseCap(probe ? probeInit : this.initInfo)
        if (canClose) {
          await targetConn
            .request('session/close', { sessionId: createdSessionId })
            .catch(() => undefined)
        }
      }
      probe?.close()
    }
  }

  private async applyNativeModeToAcpSession(
    conn: AcpConnectionLike,
    acpSessionId: string,
    nativeModeId: string,
    localSessionId?: string
  ): Promise<{ ok: boolean; nativeMode?: string; error?: string }> {
    const cleanMode = nativeModeId.trim()
    if (!cleanMode) return { ok: false, error: 'modeId 不能为空' }
    const trySessionMode = async () =>
      conn.request<unknown>('session/set_mode', {
        sessionId: acpSessionId,
        modeId: cleanMode,
      })
    const tryConfigOption = async () =>
      conn.request<unknown>('session/set_config_option', {
        sessionId: acpSessionId,
        configId: this.cachedModeConfigId || 'mode',
        value: cleanMode,
      })
    const attempts =
      this.cachedModeMechanism === 'config-option'
        ? [
            { kind: 'config-option' as const, run: tryConfigOption },
            { kind: 'session-mode' as const, run: trySessionMode },
          ]
        : [
            { kind: 'session-mode' as const, run: trySessionMode },
            { kind: 'config-option' as const, run: tryConfigOption },
          ]
    let lastError: unknown = null
    for (const attempt of attempts) {
      try {
        const resp = await attempt.run()
        this.cachedModeMechanism = attempt.kind
        let reportedNativeMode: string | undefined
        if (resp && typeof resp === 'object') {
          const extracted = this.rememberConfigOptions(resp, this.cachedAppliedModelId, {
            emitDiscovery: false,
            sessionIdForEvent: localSessionId,
            acpSessionId,
          })
          reportedNativeMode = extracted.currentMode
        }
        const finalNative = reportedNativeMode ?? cleanMode
        this.nativeModeByAcpSession.set(acpSessionId, finalNative)
        return { ok: true, nativeMode: finalNative }
      } catch (err) {
        lastError = err
      }
    }
    return {
      ok: false,
      error: lastError instanceof Error ? lastError.message : String(lastError ?? '切换模式失败'),
    }
  }

  private async applyModeToAcpSession(
    conn: AcpConnectionLike,
    acpSessionId: string,
    modeId: string,
    localSessionId?: string,
    opts?: { emitDiscovery?: boolean; preserveCachedMode?: boolean }
  ): Promise<{
    ok: boolean
    currentMode?: string
    modes?: ProviderModeOption[]
    autoApproveToolCallIds?: string[]
    error?: string
  }> {
    const cleanMode = modeId.trim()
    if (!cleanMode) return { ok: false, error: 'modeId 不能为空' }
    const autoAcceptCfg = this.getAutoAcceptConfig()
    const currentlyAutoAccept = this.autoAcceptByAcpSession.get(acpSessionId) === true
    if (autoAcceptCfg && (cleanMode === autoAcceptCfg.mode.id || currentlyAutoAccept)) {
      const prevAutoAccept = currentlyAutoAccept
      const enableAutoAccept = cleanMode === autoAcceptCfg.mode.id
      const targetNativeMode = enableAutoAccept ? autoAcceptCfg.nativeMode : cleanMode
      const alreadySuppressed = this.suppressingModeUpdates.has(acpSessionId)
      this.suppressingModeUpdates.add(acpSessionId)
      try {
        this.autoAcceptByAcpSession.set(acpSessionId, false)
        if (this.nativeModeByAcpSession.get(acpSessionId) !== targetNativeMode) {
          const res = await this.applyNativeModeToAcpSession(
            conn,
            acpSessionId,
            targetNativeMode,
            localSessionId
          )
          if (!res.ok) {
            this.autoAcceptByAcpSession.set(acpSessionId, prevAutoAccept)
            return { ok: false, error: res.error }
          }
        }
        if (this.nativeModeByAcpSession.get(acpSessionId) !== targetNativeMode) {
          this.autoAcceptByAcpSession.set(acpSessionId, prevAutoAccept)
          return {
            ok: false,
            error: `ACP 智能体未能切换到原生模式 '${targetNativeMode}'`,
          }
        }
        this.autoAcceptByAcpSession.set(acpSessionId, enableAutoAccept)
        this.lastAppliedModeBySession.set(acpSessionId, cleanMode)
        if (!opts?.preserveCachedMode) {
          this.cachedCurrentMode = cleanMode
        }
      } finally {
        if (!alreadySuppressed) {
          this.suppressingModeUpdates.delete(acpSessionId)
        }
      }
      if (opts?.emitDiscovery !== false) {
        const snap = this.getDiscoverySnapshot()
        if (snap) this.onDiscoveryUpdate?.(snap)
      }
      const activeRun = this.activeRunByAcpSession.get(acpSessionId)
      const autoApproveToolCallIds =
        enableAutoAccept && !activeRun?.disallowUnattendedMode
          ? Array.from(this.pendingAutoApprovableToolCalls.get(acpSessionId) ?? [])
          : undefined
      return {
        ok: true,
        currentMode: cleanMode,
        ...(autoApproveToolCallIds && autoApproveToolCallIds.length > 0
          ? { autoApproveToolCallIds }
          : {}),
        ...(this.cachedModes && this.cachedModes.length > 0
          ? { modes: this.cachedModes.map((m) => ({ ...m })) }
          : {}),
      }
    }

    const nativeRes = await this.applyNativeModeToAcpSession(
      conn,
      acpSessionId,
      cleanMode,
      localSessionId
    )
    if (!nativeRes.ok) {
      return { ok: false, error: nativeRes.error }
    }
    const finalMode = nativeRes.nativeMode ?? cleanMode
    this.lastAppliedModeBySession.set(acpSessionId, finalMode)
    if (!opts?.preserveCachedMode) {
      this.cachedCurrentMode = finalMode
    }
    if (opts?.emitDiscovery !== false) {
      const snap = this.getDiscoverySnapshot()
      if (snap) this.onDiscoveryUpdate?.(snap)
    }
    return {
      ok: true,
      currentMode: finalMode,
      ...(this.cachedModes && this.cachedModes.length > 0
        ? { modes: this.cachedModes.map((m) => ({ ...m })) }
        : {}),
    }
  }

  async setSessionMode(
    localSessionId: string,
    modeId: string
  ): Promise<{
    ok: boolean
    currentMode?: string
    modes?: ProviderModeOption[]
    autoApproveToolCallIds?: string[]
    error?: string
  }> {
    const cleanMode = modeId.trim()
    if (!cleanMode) return { ok: false, error: 'modeId 不能为空' }
    const acpSessionId = localSessionId ? this.sessionMap.get(localSessionId) : undefined
    if (this.conn && acpSessionId) {
      return this.applyModeToAcpSession(this.conn, acpSessionId, cleanMode, localSessionId, {
        emitDiscovery: false,
      })
    }
    this.cachedCurrentMode = cleanMode
    return {
      ok: true,
      currentMode: cleanMode,
      ...(this.cachedModes && this.cachedModes.length > 0
        ? { modes: this.cachedModes.map((m) => ({ ...m })) }
        : {}),
    }
  }

  private supportsHttpMcp(): boolean {
    const caps = this.initInfo?.agentCapabilities as
      | {
          mcpCapabilities?: { http?: boolean }
          mcp_capabilities?: { http?: boolean }
        }
      | undefined
    const mcpCaps = caps?.mcpCapabilities ?? caps?.mcp_capabilities
    if (!mcpCaps) return true
    return mcpCaps.http !== false
  }

  private supportsImagePrompt(): boolean {
    const caps = this.initInfo?.agentCapabilities as
      | { promptCapabilities?: { image?: boolean | null } | null }
      | null
      | undefined
    return Boolean(caps?.promptCapabilities?.image)
  }

  async sendTurn(
    req: {
      sessionId: string
      runId: string
      userMessageId?: string
      prompt: string
      model?: string
      reasoningEffort?: string
      modeId?: string
      disallowUnattendedMode?: boolean
      activeDisplayId?: string
      workspaceCwd?: string
      attachments?: AgentResolvedImageAttachment[]
      mcpServers?: AcpHttpMcpServerDeclaration[]
      mcpToolNames?: string[]
      resumeContextSummary?: string
      persistedAcpSessionId?: string
      persistedAcpSessionCwd?: string
      systemPrompt?: string
      turnSystemHint?: string
    },
    emit: (ev: AgentEvent) => void,
    signal: AbortSignal
  ): Promise<void> {
    const avail = await this.isAvailable()
    if (!avail.ok) {
      emit({
        type: 'run-error',
        sessionId: req.sessionId,
        runId: req.runId,
        runtimeId: this.id,
        error: avail.reason ?? `${this.label} 不可用`,
        fallbackRuntimeId: 'builtin',
        ts: Date.now(),
      })
      return
    }

    let acpSessionId: string | undefined
    let activeConn: AcpConnectionLike | null = null
    let isNewSession = false
    let attachedHostMcp = false
    let emittedText = false
    let cancelGraceTimedOut = false
    const emitTracked = (ev: AgentEvent) => {
      if (ev.type === 'text-delta' && ev.delta) emittedText = true
      emit(ev)
    }
    const onAbort = () => {
      const targetConn = activeConn ?? this.conn
      if (acpSessionId && targetConn) {
        const active = this.activeRunByAcpSession.get(acpSessionId)
        if (
          active &&
          (active.phase === 'background-wait' || active.phase === 'unsolicited-background')
        ) {
          void this.interruptBackgroundSession(acpSessionId, req.sessionId, targetConn).catch(
            () => undefined
          )
        } else {
          void targetConn
            .notify('session/cancel', { sessionId: acpSessionId })
            .catch(() => undefined)
        }
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const conn = await raceWithAbort(this.ensureConnection(), signal)
      activeConn = conn
      if (signal.aborted) {
        emitTracked({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
        return
      }

      const autoAcceptCfg = this.getAutoAcceptConfig()
      const requestedMode = req.modeId?.trim()
      const downgradedFromUnattended = Boolean(
        req.disallowUnattendedMode &&
          autoAcceptCfg &&
          requestedMode === autoAcceptCfg.mode.id
      )
      const targetMode = downgradedFromUnattended ? autoAcceptCfg!.nativeMode : requestedMode

      acpSessionId = this.sessionMap.get(req.sessionId)
      let reopenedForTools = false
      const prevMcpTools = this.sessionMcpTools.get(req.sessionId)
      if (
        acpSessionId &&
        req.mcpToolNames?.includes('session__report_to_router') &&
        prevMcpTools &&
        !prevMcpTools.has('session__report_to_router')
      ) {
        if (supportsSessionCloseCap(this.initInfo)) {
          await conn.request('session/close', { sessionId: acpSessionId }).catch(() => undefined)
        }
        this.clearAcpSessionState(acpSessionId, req.sessionId)
        acpSessionId = undefined
        reopenedForTools = true
      }
      let shouldSuppressModeUpdates = false
      let setupAcpSessionId: string | undefined
      try {
        if (!acpSessionId) {
          const cwd = resolveAbsoluteCwd(
            req.workspaceCwd?.trim() ? req.workspaceCwd : this.config.cwd
          )
          const effectiveMcpServers =
            this.supportsHttpMcp() && req.mcpServers?.length ? req.mcpServers : []
          const resumable =
            this.resumableAcpSessionByLocal.get(req.sessionId) ??
            (req.persistedAcpSessionId?.trim()
              ? {
                  acpSessionId: req.persistedAcpSessionId.trim(),
                  cwd: req.persistedAcpSessionCwd?.trim()
                    ? resolveAbsoluteCwd(req.persistedAcpSessionCwd)
                    : cwd,
                }
              : undefined)
          let resumedResp: unknown = null
          if (resumable && resumable.cwd === cwd && supportsSessionResumeCap(this.initInfo)) {
            this.resumableAcpSessionByLocal.delete(req.sessionId)
            try {
              resumedResp = await raceWithAbort(
                conn.request<unknown>('session/resume', {
                  sessionId: resumable.acpSessionId,
                  cwd,
                  mcpServers: effectiveMcpServers,
                }),
                signal,
                ACP_HANDSHAKE_TIMEOUT_MS,
                `ACP session/resume (${this.id})`
              )
              acpSessionId = resumable.acpSessionId
              isNewSession = false
              attachedHostMcp = effectiveMcpServers.some((s) => s.name === HOST_MCP_SERVER_NAME)
            } catch (err) {
              if (signal.aborted || this.conn !== conn) {
                throw err
              }
              resumedResp = null
            }
          }

          let sessionSetupResp: unknown = resumedResp
          if (!acpSessionId) {
            isNewSession = true
            let created: NewSessionResponse
            try {
              created = await raceWithAbort(
                conn.request<NewSessionResponse>('session/new', {
                  cwd,
                  mcpServers: effectiveMcpServers,
                }),
                signal,
                ACP_HANDSHAKE_TIMEOUT_MS,
                `ACP session/new (${this.id})`
              )
              attachedHostMcp = effectiveMcpServers.some((s) => s.name === HOST_MCP_SERVER_NAME)
            } catch (err) {
              if (effectiveMcpServers.length === 0 || signal.aborted || this.conn !== conn) {
                throw err
              }
              created = await raceWithAbort(
                conn.request<NewSessionResponse>('session/new', {
                  cwd,
                  mcpServers: [],
                }),
                signal,
                ACP_HANDSHAKE_TIMEOUT_MS,
                `ACP session/new (${this.id})`
              )
              attachedHostMcp = false
            }
            acpSessionId = created.sessionId
            sessionSetupResp = created
          }

          setupAcpSessionId = acpSessionId
          this.sessionCwdByAcpSession.set(acpSessionId, cwd)
          shouldSuppressModeUpdates = Boolean(targetMode || downgradedFromUnattended)
          if (shouldSuppressModeUpdates) {
            this.suppressingModeUpdates.add(acpSessionId)
          }
          this.sessionMap.set(req.sessionId, acpSessionId)
          this.localSessionByAcpSession.set(acpSessionId, req.sessionId)
          this.onSessionBound?.({
            runtimeId: this.id,
            localSessionId: req.sessionId,
            acpSessionId,
            cwd,
          })
          this.sessionMcpTools.set(
            req.sessionId,
            attachedHostMcp ? new Set(req.mcpToolNames ?? []) : new Set()
          )
          this.rememberConfigOptions(sessionSetupResp, undefined, {
            emitDiscovery: true,
            sessionIdForEvent: req.sessionId,
            runIdForEvent: req.runId,
            acpSessionId,
          })
        } else {
          setupAcpSessionId = acpSessionId
          shouldSuppressModeUpdates = Boolean(
            downgradedFromUnattended ||
              (targetMode && this.lastAppliedModeBySession.get(acpSessionId) !== targetMode)
          )
          if (shouldSuppressModeUpdates) {
            this.suppressingModeUpdates.add(acpSessionId)
          }
          this.localSessionByAcpSession.set(acpSessionId, req.sessionId)
        }

        // 这两次调用都会返回会话的完整选项列表，这也是智能体上报当前生效模型
        // 思考等级的唯一来源。
        if (req.model && req.model !== 'default') {
          const updated = await raceWithAbort(
            conn.request<unknown>('session/set_config_option', {
              sessionId: acpSessionId,
              configId: this.cachedModelConfigId,
              value: req.model,
            }),
            signal,
            ACP_HANDSHAKE_TIMEOUT_MS,
            `ACP session/set_config_option (${this.id})`
          ).catch((err) => {
            if (signal.aborted) throw err
            return null
          })
          if (updated) {
            this.rememberConfigOptions(updated, req.model, {
              emitDiscovery: true,
              sessionIdForEvent: req.sessionId,
              runIdForEvent: req.runId,
              acpSessionId,
            })
          }
        }

        const hasEmptyDefaultOption = Boolean(
          this.cachedReasoningOptions?.some((o) => o.id === '')
        )
        const prevReasoning = this.lastAppliedReasoningBySession.get(acpSessionId)
        const shouldSetExplicitReasoning =
          req.reasoningEffort !== undefined && req.reasoningEffort !== 'default'
        const shouldResetToEmptyDefault =
          req.reasoningEffort === 'default' &&
          hasEmptyDefaultOption &&
          prevReasoning !== undefined &&
          prevReasoning !== ''

        if (shouldSetExplicitReasoning || shouldResetToEmptyDefault) {
          const targetReasoning = shouldResetToEmptyDefault ? '' : req.reasoningEffort!
          const updated = await raceWithAbort(
            conn.request<unknown>('session/set_config_option', {
              sessionId: acpSessionId,
              configId: this.cachedReasoningConfigId,
              value: targetReasoning,
            }),
            signal,
            ACP_HANDSHAKE_TIMEOUT_MS,
            `ACP session/set_config_option (${this.id})`
          ).catch((err) => {
            if (signal.aborted) throw err
            return null
          })
          if (updated) {
            this.lastAppliedReasoningBySession.set(acpSessionId, targetReasoning)
            this.rememberConfigOptions(updated, this.cachedAppliedModelId, {
              emitDiscovery: true,
              sessionIdForEvent: req.sessionId,
              runIdForEvent: req.runId,
              acpSessionId,
            })
          }
        }

        const hasDefaultMode = Boolean(this.cachedModes?.some((m) => m.id === 'default'))
        if (targetMode && (targetMode !== 'default' || hasDefaultMode)) {
          const shouldApplyMode = isNewSession
            ? targetMode !== this.nativeModeByAcpSession.get(acpSessionId) ||
              targetMode === autoAcceptCfg?.mode.id
            : this.lastAppliedModeBySession.get(acpSessionId) !== targetMode
          if (shouldApplyMode) {
            await raceWithAbort(
              this.applyModeToAcpSession(
                conn,
                acpSessionId,
                targetMode,
                req.sessionId,
                downgradedFromUnattended
                  ? { emitDiscovery: false, preserveCachedMode: true }
                  : undefined
              ),
              signal,
              ACP_HANDSHAKE_TIMEOUT_MS,
              `ACP session/set_mode (${this.id})`
            ).catch((err) => {
              if (signal.aborted) throw err
              return undefined
            })
          } else if (isNewSession && !downgradedFromUnattended) {
            this.lastAppliedModeBySession.set(acpSessionId, targetMode)
            this.cachedCurrentMode = targetMode
          }
        }
      } finally {
        if (setupAcpSessionId && shouldSuppressModeUpdates) {
          this.suppressingModeUpdates.delete(setupAcpSessionId)
        }
      }

      if (signal.aborted) {
        emitTracked({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
        return
      }

      let rejectConnExit!: (err: Error) => void
      const connExitPromise = new Promise<never>((_, reject) => {
        rejectConnExit = reject
      })
      void connExitPromise.catch(() => undefined)

      const bgState = this.getOrCreateBackgroundState(acpSessionId)
      bgState.inFlightParentToolIds.clear()
      bgState.retryScheduled = false
      bgState.compacting = false
      bgState.onIdleSettled = undefined
      bgState.lastActivityKind = 'none'
      bgState.lastActivityTs = Date.now()
      this.clearBackgroundSettleTimer(acpSessionId)

      this.activeRunByAcpSession.set(acpSessionId, {
        localSessionId: req.sessionId,
        runId: req.runId,
        ...(req.userMessageId ? { localUserMessageId: req.userMessageId } : {}),
        phase: 'prompt',
        disallowUnattendedMode: req.disallowUnattendedMode,
        conn,
        onConnExit: rejectConnExit,
        emit: emitTracked,
      })
      this.activeSessionByRun.set(req.runId, acpSessionId)
      this.activeConnByRun.set(req.runId, conn)

      const trimmedSystemPrompt = req.systemPrompt?.trim()
      const trimmedTurnHint = req.turnSystemHint?.trim()
      const trimmedResume = req.resumeContextSummary?.trim()
      const prefixParts: string[] = []
      if (isNewSession && trimmedSystemPrompt) {
        prefixParts.push(
          `<host_instructions>\n${trimmedSystemPrompt}${
            attachedHostMcp
              ? `\n\n[MCP 工具名映射] 宿主已通过 ${HOST_MCP_SERVER_NAME} MCP 服务注入允许的宿主工具。因工具名限制，宿主工具名中的 "." 已映射为 "__"（例如 router.workspace.list -> router__workspace__list 或 mcp__${HOST_MCP_SERVER_NAME}__router__workspace__list、router.comm.ask -> router__comm__ask、router.trigger.create -> router__trigger__create、router.skill.read -> router__skill__read、desktop.inspect -> desktop__inspect）。`
              : ''
          }\n</host_instructions>`
        )
      }
      if ((isNewSession || reopenedForTools) && trimmedResume) {
        prefixParts.push(`<previous_session_context>\n${trimmedResume}\n</previous_session_context>`)
      }
      if (
        trimmedTurnHint &&
        !(isNewSession && trimmedSystemPrompt && trimmedSystemPrompt.includes(trimmedTurnHint))
      ) {
        prefixParts.push(`<host_turn_context>\n${trimmedTurnHint}\n</host_turn_context>`)
      }
      const effectivePrompt =
        prefixParts.length > 0 ? `${prefixParts.join('\n\n')}\n\n${req.prompt}` : req.prompt
      const imageAttachments = (req.attachments ?? []).filter(
        (a): a is AgentResolvedImageAttachment =>
          Boolean(a && a.kind === 'image' && a.dataBase64 && a.mimeType)
      )
      const promptBlocks: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string; uri?: string }
      > = []
      if (imageAttachments.length > 0 && this.supportsImagePrompt()) {
        promptBlocks.push({
          type: 'text',
          text: effectivePrompt.trim().length > 0 ? effectivePrompt : '请查看附带的图片。',
        })
        for (const img of imageAttachments) {
          promptBlocks.push({
            type: 'image',
            data: img.dataBase64,
            mimeType: img.mimeType,
            ...(img.absolutePath ? { uri: pathToFileURL(img.absolutePath).href } : {}),
          })
        }
      } else if (imageAttachments.length > 0) {
        const fallbackLines = imageAttachments.map(
          (img) => `[附带图片: ${img.name} (${img.mimeType}) -> ${img.absolutePath}]`
        )
        const baseText = effectivePrompt.trim().length > 0 ? `${effectivePrompt}\n\n` : ''
        promptBlocks.push({
          type: 'text',
          text: `${baseText}${fallbackLines.join('\n')}`,
        })
      } else {
        promptBlocks.push({ type: 'text', text: effectivePrompt })
      }

      const promptPromise = conn.request<PromptResponse>('session/prompt', {
        sessionId: acpSessionId,
        prompt: promptBlocks,
      })
      void promptPromise.catch(() => undefined)

      let cancelGraceTimer: NodeJS.Timeout | null = null
      let onCancelGraceAbort: (() => void) | null = null
      const cancelGracePromise = new Promise<typeof CANCEL_TIMED_OUT>((resolve) => {
        const arm = () => {
          if (cancelGraceTimer) return
          cancelGraceTimer = setTimeout(() => {
            cancelGraceTimer = null
            resolve(CANCEL_TIMED_OUT)
          }, this.cancelGraceMs)
          cancelGraceTimer.unref?.()
        }
        if (signal.aborted) {
          arm()
        } else {
          onCancelGraceAbort = arm
          signal.addEventListener('abort', arm, { once: true })
        }
      })

      let res: PromptResponse
      try {
        const raced = await Promise.race([promptPromise, connExitPromise, cancelGracePromise])
        if (raced === CANCEL_TIMED_OUT) {
          cancelGraceTimedOut = true
          emitTracked({
            type: 'run-cancelled',
            sessionId: req.sessionId,
            runId: req.runId,
            runtimeId: this.id,
            ts: Date.now(),
          })
          return
        }
        res = raced
      } finally {
        if (cancelGraceTimer) {
          clearTimeout(cancelGraceTimer)
          cancelGraceTimer = null
        }
        if (onCancelGraceAbort) {
          signal.removeEventListener('abort', onCancelGraceAbort)
          onCancelGraceAbort = null
        }
      }

      const promptRespRec = res as unknown as { messageId?: unknown; userMessageId?: unknown } | null
      const echoedUserMsgId =
        typeof promptRespRec?.messageId === 'string'
          ? promptRespRec.messageId
          : typeof promptRespRec?.userMessageId === 'string'
            ? promptRespRec.userMessageId
            : undefined
      if (echoedUserMsgId && req.userMessageId) {
        this.recordEntityMapping(acpSessionId, echoedUserMsgId, req.userMessageId)
      }

      const promptUsage = (res as unknown as {
        usage?: {
          inputTokens?: number
          outputTokens?: number
          cachedReadTokens?: number
          totalTokens?: number
        } | null
      })?.usage
      if (promptUsage) {
        const inputTokens = typeof promptUsage.inputTokens === 'number' ? promptUsage.inputTokens : undefined
        const outputTokens = typeof promptUsage.outputTokens === 'number' ? promptUsage.outputTokens : undefined
        const cachedInputTokens =
          typeof promptUsage.cachedReadTokens === 'number' ? promptUsage.cachedReadTokens : undefined
        const totalTokens =
          typeof promptUsage.totalTokens === 'number'
            ? promptUsage.totalTokens
            : inputTokens !== undefined || outputTokens !== undefined
              ? (inputTokens ?? 0) + (outputTokens ?? 0)
              : undefined
        emitTracked({
          type: 'usage-updated',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          usage: {
            inputTokens,
            outputTokens,
            cachedInputTokens,
            totalTokens,
            updatedAt: Date.now(),
          },
          ts: Date.now(),
        })
      }

      if (signal.aborted || res?.stopReason === 'cancelled') {
        emitTracked({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
      } else if (!emittedText && res?.stopReason === 'max_turn_requests') {
        emitTracked({
          type: 'text-delta',
          sessionId: req.sessionId,
          runId: req.runId,
          delta: '（ACP 智能体已达到单轮最大请求步数上限，任务未完全结束。）',
          ts: Date.now(),
        })
      } else if (!emittedText && res?.stopReason === 'refusal') {
        emitTracked({
          type: 'text-delta',
          sessionId: req.sessionId,
          runId: req.runId,
          delta: '（ACP 智能体拒绝了本次请求。）',
          ts: Date.now(),
        })
      } else {
        const currentAcpSessionId = acpSessionId!
        if (this.getTrackedOpenChildCount(currentAcpSessionId) > 0) {
          const active = this.activeRunByAcpSession.get(currentAcpSessionId)
          if (active && active.runId === req.runId) {
            active.phase = 'background-wait'
            active.needsParagraphBreakBeforeNextText = emittedText
          }
          const bg = this.getOrCreateBackgroundState(currentAcpSessionId)
          let onBgAbort: (() => void) | null = null
          const bgWaitPromise = new Promise<void>((resolve) => {
            bg.onIdleSettled = () => {
              bg.onIdleSettled = undefined
              resolve()
            }
            if (signal.aborted) {
              bg.onIdleSettled = undefined
              resolve()
            } else {
              onBgAbort = () => {
                bg.onIdleSettled = undefined
                this.clearBackgroundSettleTimer(currentAcpSessionId)
                resolve()
              }
              signal.addEventListener('abort', onBgAbort, { once: true })
            }
          })
          this.scheduleBackgroundSettleIfEligible(currentAcpSessionId)
          try {
            await Promise.race([bgWaitPromise, connExitPromise])
          } finally {
            bg.onIdleSettled = undefined
            this.clearBackgroundSettleTimer(currentAcpSessionId)
            if (onBgAbort) {
              signal.removeEventListener('abort', onBgAbort)
              onBgAbort = null
            }
          }
          if (signal.aborted) {
            emitTracked({
              type: 'run-cancelled',
              sessionId: req.sessionId,
              runId: req.runId,
              runtimeId: this.id,
              ts: Date.now(),
            })
            return
          }
        }
        this.closeUntrackedChildRecordsForRun(currentAcpSessionId, req.runId)
      }
    } catch (err) {
      if (signal.aborted) {
        emitTracked({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
        return
      }
      const detailed = attachStderrDetail(err, activeConn ?? this.conn)
      // 仅在出错连接仍是当前连接时重置，避免误杀已重连的新连接。
      if (!activeConn || this.conn === activeConn) {
        this.dispose()
      }
      emitTracked({
        type: 'run-error',
        sessionId: req.sessionId,
        runId: req.runId,
        runtimeId: this.id,
        error: detailed.message,
        fallbackRuntimeId: 'builtin',
        ts: Date.now(),
      })
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.activeSessionByRun.delete(req.runId)
      this.activeConnByRun.delete(req.runId)
      if (acpSessionId) {
        this.clearBackgroundSettleTimer(acpSessionId)
        const bg = this.sessionBackgroundStates.get(acpSessionId)
        if (bg) {
          bg.onIdleSettled = undefined
          bg.inFlightParentToolIds.clear()
          bg.retryScheduled = false
          bg.compacting = false
        }
      }
      if (acpSessionId && this.activeRunByAcpSession.get(acpSessionId)?.runId === req.runId) {
        this.activeRunByAcpSession.delete(acpSessionId)
        const prefix = `${acpSessionId}:`
        for (const key of Array.from(this.toolSnapshots.keys())) {
          if (key.startsWith(prefix)) this.toolSnapshots.delete(key)
        }
      }
      if (cancelGraceTimedOut && acpSessionId) {
        this.clearAcpSessionState(acpSessionId, req.sessionId)
        const hasOtherActiveOnConn =
          Boolean(activeConn) &&
          Array.from(this.activeRunByAcpSession.values()).some((r) => r.conn === activeConn)
        if (!hasOtherActiveOnConn && (!activeConn || this.conn === activeConn)) {
          this.dispose()
        } else if (hasOtherActiveOnConn && activeConn && supportsSessionCloseCap(this.initInfo)) {
          void activeConn.request('session/close', { sessionId: acpSessionId }).catch(() => undefined)
        }
      }
    }
  }

  async queryQuota(): Promise<ProviderRemainingQuota | null> {
    if (!this.config.enabled || !this.config.command?.trim()) {
      return null
    }
    if (this.isOpenCodeRuntime()) {
      return this.queryOpenCodeGoQuota()
    }
    if (!this.isAntigravityRuntime()) {
      return null
    }
    const queriedAt = Date.now()
    try {
      const env: NodeJS.ProcessEnv = { ...process.env }
      for (const [k, v] of Object.entries(this.config.env ?? {})) {
        env[k] = expandEnvPlaceholders(v, env)
      }
      const invocation = resolveAgyQuotaInvocation(this.config, env)
      if (!invocation) return null
      const cwd = resolveAbsoluteCwd(this.config.cwd, env)
      const output = await this.quotaRunner(invocation.command, invocation.args, {
        cwd,
        env,
        timeoutMs: ACP_QUOTA_TIMEOUT_MS,
      })
      return parseAgyUsageQuota(output, {
        id: this.id,
        label: this.label,
        queriedAt,
      })
    } catch (err) {
      return {
        providerKey: `acp:${this.id}`,
        providerKind: 'acp',
        providerId: this.id,
        providerLabel: this.label,
        status: 'error',
        buckets: [],
        error: err instanceof Error ? err.message : String(err),
        queriedAt: Date.now(),
      }
    }
  }

  getSessionActionsCapabilitySnapshot(
    localSessionId: string,
    persistedBinding?: { acpSessionId?: string; runtimeId?: string }
  ): {
    activeAcpSessionId?: string
    supportsFork: boolean
    supportsRewind: boolean
    cursors: AcpSessionCursorRecord[]
  } {
    const liveAcpSessionId = this.conn ? this.sessionMap.get(localSessionId) : undefined
    const persistedAcpSessionId =
      persistedBinding?.acpSessionId && persistedBinding.runtimeId === this.id
        ? persistedBinding.acpSessionId
        : undefined
    const activeAcpSessionId = liveAcpSessionId ?? persistedAcpSessionId
    if (!activeAcpSessionId) {
      return {
        supportsFork: false,
        supportsRewind: false,
        cursors: [],
      }
    }
    const cursorMap = liveAcpSessionId ? this.cursorsByAcpSession.get(liveAcpSessionId) : undefined
    return {
      activeAcpSessionId,
      supportsFork: this.initInfo
        ? supportsSessionForkCap(this.initInfo)
        : Boolean(this.cachedSupportsFork),
      supportsRewind: this.initInfo
        ? supportsSessionRewindCap(this.initInfo)
        : Boolean(this.cachedSupportsRewind),
      cursors: cursorMap
        ? Array.from(cursorMap.values()).map((c) => ({
            ...c,
            ...(c.anchor ? { anchor: { ...c.anchor } } : {}),
          }))
        : [],
    }
  }

  async forkSession(opts: {
    sourceLocalSessionId: string
    cursorId?: string
    workspaceCwd?: string
    fallbackAcpSessionId?: string
    fallbackCwd?: string
  }): Promise<
    | { ok: true; acpSessionId: string; cwd: string }
    | { ok: false; invalidCursor?: boolean; staleSession?: boolean; error: string }
  > {
    let conn = this.conn
    if (!conn) {
      try {
        conn = await this.ensureConnection()
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const isLiveMapped = this.sessionMap.has(opts.sourceLocalSessionId)
    const sourceAcpSessionId =
      this.sessionMap.get(opts.sourceLocalSessionId) ?? opts.fallbackAcpSessionId
    if (!sourceAcpSessionId) {
      return { ok: false, error: '当前 ACP 会话尚未建立或已断开连接' }
    }
    const cursorMap = this.cursorsByAcpSession.get(sourceAcpSessionId)
    const hasForkCursor = Boolean(
      cursorMap && Array.from(cursorMap.values()).some((c) => c.canFork)
    )
    if (!supportsSessionForkCap(this.initInfo) && !hasForkCursor) {
      return { ok: false, error: '当前 ACP 智能体不支持 session/fork' }
    }
    if (opts.cursorId) {
      const target = cursorMap?.get(opts.cursorId)
      if (!target || !target.canFork) {
        return { ok: false, invalidCursor: true, error: '指定的分支游标已失效或不支持 fork' }
      }
    }
    const cwd = resolveAbsoluteCwd(
      opts.workspaceCwd?.trim()
        ? opts.workspaceCwd
        : (this.sessionCwdByAcpSession.get(sourceAcpSessionId) ?? opts.fallbackCwd ?? this.config.cwd)
    )
    try {
      const res = await conn.request<{ sessionId?: string }>('session/fork', {
        sessionId: sourceAcpSessionId,
        cwd,
        mcpServers: [],
        ...(opts.cursorId ? { cursorId: opts.cursorId } : {}),
      })
      if (!res?.sessionId || typeof res.sessionId !== 'string') {
        return { ok: false, error: 'ACP session/fork 未返回有效 sessionId' }
      }
      return { ok: true, acpSessionId: res.sessionId, cwd }
    } catch (err) {
      const isInvalidParams = isJsonRpcInvalidParamsError(err)
      const invalidCursor = Boolean(opts.cursorId && isInvalidParams)
      const staleSession = Boolean(!opts.cursorId && !isLiveMapped && isInvalidParams)
      if (invalidCursor && opts.cursorId && cursorMap) {
        cursorMap.delete(opts.cursorId)
        this.onSessionCursorsChanged?.({
          runtimeId: this.id,
          localSessionId: opts.sourceLocalSessionId,
          acpSessionId: sourceAcpSessionId,
        })
      }
      return {
        ok: false,
        ...(invalidCursor ? { invalidCursor: true } : {}),
        ...(staleSession ? { staleSession: true } : {}),
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  bindForkedSession(newLocalSessionId: string, acpSessionId: string, cwd: string): void {
    this.sessionMap.set(newLocalSessionId, acpSessionId)
    this.localSessionByAcpSession.set(acpSessionId, newLocalSessionId)
    this.sessionCwdByAcpSession.set(acpSessionId, cwd)
    this.sessionMcpTools.delete(newLocalSessionId)
    this.onSessionBound?.({
      runtimeId: this.id,
      localSessionId: newLocalSessionId,
      acpSessionId,
      cwd,
    })
  }

  async closeDetachedAcpSession(acpSessionId: string): Promise<void> {
    if (this.conn && supportsSessionCloseCap(this.initInfo)) {
      await this.conn.request('session/close', { sessionId: acpSessionId }).catch(() => undefined)
    }
  }

  async rewindSession(opts: {
    localSessionId: string
    cursorId: string
  }): Promise<{ ok: true } | { ok: false; invalidCursor?: boolean; error: string }> {
    const conn = this.conn
    const acpSessionId = this.sessionMap.get(opts.localSessionId)
    if (!conn || !acpSessionId) {
      return { ok: false, error: '当前 ACP 会话尚未建立或已断开连接' }
    }
    const cursorMap = this.cursorsByAcpSession.get(acpSessionId)
    const target = cursorMap?.get(opts.cursorId)
    if (!target || !target.canRewind) {
      return { ok: false, invalidCursor: true, error: '指定的回退游标已失效或不支持 rewind' }
    }
    const pending = { cursorId: opts.cursorId, sawNotification: false }
    this.pendingClientRewindByAcpSession.set(acpSessionId, pending)
    try {
      await conn.request('session/rewind', {
        sessionId: acpSessionId,
        cursorId: opts.cursorId,
      })
      if (!pending.sawNotification) {
        this.pruneCursorsFrom(acpSessionId, opts.cursorId)
        this.onSessionCursorsChanged?.({
          runtimeId: this.id,
          localSessionId: opts.localSessionId,
          acpSessionId,
        })
      }
      return { ok: true }
    } catch (err) {
      const invalidCursor = isJsonRpcInvalidParamsError(err)
      if (invalidCursor && cursorMap) {
        cursorMap.delete(opts.cursorId)
        this.onSessionCursorsChanged?.({
          runtimeId: this.id,
          localSessionId: opts.localSessionId,
          acpSessionId,
        })
      }
      return {
        ok: false,
        ...(invalidCursor ? { invalidCursor: true } : {}),
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      if (this.pendingClientRewindByAcpSession.get(acpSessionId) === pending) {
        this.pendingClientRewindByAcpSession.delete(acpSessionId)
      }
    }
  }

  async closeSession(localSessionId: string): Promise<void> {
    this.resumableAcpSessionByLocal.delete(localSessionId)
    const acpSessionId = this.sessionMap.get(localSessionId)
    if (!acpSessionId) return
    const conn = this.conn
    this.clearAcpSessionState(acpSessionId, localSessionId)
    if (conn && supportsSessionCloseCap(this.initInfo)) {
      await conn.request('session/close', { sessionId: acpSessionId }).catch(() => undefined)
    }
  }

  async cancel(runId: string): Promise<void> {
    const acpSessionId = this.activeSessionByRun.get(runId)
    const conn = this.activeConnByRun.get(runId) ?? this.conn
    if (!acpSessionId || !conn) return
    const active = this.activeRunByAcpSession.get(acpSessionId)
    if (
      active &&
      (active.phase === 'background-wait' || active.phase === 'unsolicited-background')
    ) {
      const localSessionId = active.localSessionId
      const isUnsolicited = active.phase === 'unsolicited-background'
      await this.interruptBackgroundSession(acpSessionId, localSessionId, conn)
      if (isUnsolicited && this.activeRunByAcpSession.get(acpSessionId) === active) {
        this.finishUnsolicitedBackgroundRun(acpSessionId, 'cancelled')
      }
      return
    }
    await withTimeout(
      conn.notify('session/cancel', { sessionId: acpSessionId }),
      ACP_CANCEL_NOTIFY_TIMEOUT_MS,
      'ACP session/cancel'
    ).catch(() => undefined)
  }

  dispose(): void {
    const conn = this.conn
    for (const acpId of this.sessionBackgroundStates.keys()) {
      this.clearBackgroundSettleTimer(acpId)
    }
    this.conn = null
    this.initInfo = null
    this.connectPromise = null
    this.sessionMap.clear()
    this.localSessionByAcpSession.clear()
    this.sessionMcpTools.clear()
    this.lastAppliedReasoningBySession.clear()
    this.lastAppliedModeBySession.clear()
    this.autoAcceptByAcpSession.clear()
    this.nativeModeByAcpSession.clear()
    this.pendingAutoApprovableToolCalls.clear()
    this.suppressingModeUpdates.clear()
    this.sessionBackgroundStates.clear()
    this.childSessionsByAcpSession.clear()
    this.sessionCwdByAcpSession.clear()
    this.resumableAcpSessionByLocal.clear()
    this.cursorsByAcpSession.clear()
    this.entityToLocalUserMsgByAcpSession.clear()
    this.pendingClientRewindByAcpSession.clear()
    this.activeRunByAcpSession.clear()
    this.activeSessionByRun.clear()
    this.activeConnByRun.clear()
    this.toolSnapshots.clear()
    conn?.close()
  }
}
