import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {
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
  type AgentSlashCommand,
  type AgentToolCallRecord,
  type AgentUsageSnapshot,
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
  ProviderReasoningSnapshot,
} from './provider-discovery-cache'
import type {
  AcpHttpMcpServerDeclaration,
  AgentRuntimeAdapter,
} from '@superagent/host-kernel'
import type { AcpPermissionBridge, AcpQuestionBridge } from './acp-runtime'
import { HOST_MCP_SERVER_NAME } from './loopback-mcp'
import { deriveToolCallMeta } from './conversation-model'
import { buildToolCallDetail } from './tool-detail-parser'

const CODEX_CLIENT_INFO = {
  name: 'codex_app_server_daemon',
  title: 'Superagent Codex Client',
  version: '0.1.0',
} as const

const MAX_MODEL_PAGES = 20
const STDERR_BUFFER_LIMIT = 8192

export interface CodexConnectionLike {
  readonly pid?: number
  request<T = unknown>(method: string, params?: unknown): Promise<T>
  notify(method: string, params?: unknown): void | Promise<void>
  close(): void
  getStderrTail?(): string
  onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void
}

export interface CodexConnectionHandlers {
  onNotification: (method: string, params: unknown) => void
  onRequest: (method: string, params: unknown, requestId: number | string) => Promise<unknown>
}

export type CodexConnectionFactory = (
  id: string,
  config: AgentExternalRuntimeConfig,
  handlers: CodexConnectionHandlers
) => Promise<CodexConnectionLike>

interface CodexReasoningEffortEntry {
  reasoningEffort?: string
  description?: string
}

interface CodexModelEntry {
  id: string
  displayName?: string
  isDefault?: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: CodexReasoningEffortEntry[]
}

interface ActiveCodexRun {
  localSessionId: string
  runId: string
  turnId: string | null
  emit: (ev: AgentEvent) => void
  emittedText: boolean
  usage?: AgentUsageSnapshot
  settled: boolean
  resolveDone: () => void
}

interface JsonRpcMessage {
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { message?: string; code?: number | string; data?: unknown }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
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
      // ignore
    }
    return
  }
  try {
    proc.kill()
  } catch {
    // ignore
  }
}

function resolveAbsoluteCwd(rawCwd?: string): string {
  const trimmed = rawCwd?.trim()
  if (trimmed) return path.resolve(trimmed)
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

function resolveSpawnEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      env[k] = expandEnvPlaceholders(v, env)
    }
  }
  return env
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

function mapCodexDecision(
  decision: AgentApprovalDecision | 'cancelled'
): 'accept' | 'acceptForSession' | 'decline' {
  if (decision === 'allow-once') return 'accept'
  if (decision === 'allow-session') return 'acceptForSession'
  return 'decline'
}

function buildCodexReasoningOptions(entry?: CodexModelEntry): ReasoningOptionItem[] {
  const list = entry?.supportedReasoningEfforts
  if (!Array.isArray(list) || list.length === 0) return []
  const out: ReasoningOptionItem[] = []
  const seen = new Set<string>()
  for (const raw of list) {
    const id = typeof raw?.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: id,
      ...(raw.description ? { desc: raw.description } : {}),
    })
  }
  return out
}

function extractCodexItemMeta(item: Record<string, unknown>, fallbackName: string): {
  itemId: string
  name: string
  title: string
  input: unknown
  output: unknown
  kindHint?: string
} {
  const itemType = typeof item.type === 'string' ? item.type : ''
  const itemId =
    (typeof item.id === 'string' && item.id) ||
    (typeof item.callId === 'string' && item.callId) ||
    `codex-item-${Date.now().toString(36)}`

  if (itemType === 'commandExecution') {
    const cmd =
      typeof item.command === 'string'
        ? item.command
        : Array.isArray(item.command)
          ? item.command.join(' ')
          : ''
    const outText =
      typeof item.aggregatedOutput === 'string'
        ? item.aggregatedOutput
        : item.output ?? null
    return {
      itemId,
      name: 'shell',
      title: cmd ? `shell: ${cmd}` : 'shell',
      input: { command: cmd, ...(item.cwd ? { cwd: item.cwd } : {}) },
      output: outText,
      kindHint: 'execute',
    }
  }
  if (itemType === 'fileChange') {
    const changes = item.changes ?? item.files ?? item.patch ?? null
    return {
      itemId,
      name: 'apply_patch',
      title: 'apply_patch',
      input: { changes },
      output: item.output ?? item.status ?? null,
      kindHint: 'edit',
    }
  }
  if (itemType === 'mcpToolCall') {
    const server = typeof item.server === 'string' ? item.server : ''
    const toolName = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : fallbackName
    const fullName = server && toolName && !toolName.includes('__') ? `${server}__${toolName}` : toolName
    return {
      itemId,
      name: fullName,
      title: fullName,
      input: item.arguments ?? item.input ?? {},
      output: item.result ?? item.output ?? null,
    }
  }
  if (itemType === 'webSearch') {
    const query = typeof item.query === 'string' ? item.query : ''
    return {
      itemId,
      name: 'web_search',
      title: query ? `web_search: ${query}` : 'web_search',
      input: { query },
      output: item.results ?? item.output ?? null,
      kindHint: 'search',
    }
  }
  if (itemType === 'collabAgentToolCall') {
    const toolName = typeof item.tool === 'string' ? item.tool : 'collab_agent'
    return {
      itemId,
      name: toolName,
      title: toolName,
      input: item.arguments ?? item.prompt ?? {},
      output: item.result ?? item.output ?? null,
    }
  }
  return {
    itemId,
    name: typeof item.name === 'string' ? item.name : fallbackName,
    title: typeof item.title === 'string' ? item.title : typeof item.name === 'string' ? item.name : fallbackName,
    input: item.arguments ?? item.input ?? {},
    output: item.result ?? item.output ?? null,
  }
}

const CODEX_TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'webSearch',
  'collabAgentToolCall',
])

function toCodexMcpServerConfig(decl: AcpHttpMcpServerDeclaration): Record<string, unknown> {
  const headers: Record<string, string> = {}
  for (const h of decl.headers ?? []) {
    if (h?.name) headers[h.name] = h.value
  }
  return {
    url: decl.url,
    ...(Object.keys(headers).length > 0 ? { http_headers: headers } : {}),
  }
}

function buildQuestionFieldsFromCodex(rawQuestions: unknown): AgentQuestionField[] {
  if (!Array.isArray(rawQuestions)) return []
  const fields: AgentQuestionField[] = []
  for (let i = 0; i < rawQuestions.length; i += 1) {
    const q = rawQuestions[i]
    if (!isRecord(q)) continue
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined
    const key = (typeof q.id === 'string' && q.id) || header || `q${i + 1}`
    const label =
      (typeof q.question === 'string' && q.question) ||
      header ||
      key
    const rawOptions = Array.isArray(q.options) ? q.options : []
    const options: AgentQuestionOption[] = rawOptions
      .map((opt): AgentQuestionOption | null => {
        if (typeof opt === 'string') return { value: opt, label: opt }
        if (isRecord(opt) && typeof opt.label === 'string') {
          const description =
            typeof opt.description === 'string' && opt.description.trim()
              ? opt.description.trim()
              : undefined
          return {
            value: typeof opt.value === 'string' ? opt.value : opt.label,
            label: opt.label,
            ...(description ? { description } : {}),
          }
        }
        return null
      })
      .filter((x): x is AgentQuestionOption => x !== null)
    const isMultiple =
      options.length > 0 &&
      (q.multiple === true ||
        q.isMultiple === true ||
        q.is_multiple === true ||
        q.multiSelect === true ||
        q.multi_select === true)
    const allowOther =
      options.length > 0 &&
      (q.isOther === true ||
        q.is_other === true ||
        q.allowOther === true ||
        q.allow_other === true)
    fields.push({
      key,
      ...(header ? { header } : {}),
      label,
      type: options.length > 0 ? (isMultiple ? 'multiselect' : 'select') : 'string',
      required: true,
      ...(options.length > 0 ? { options } : {}),
      ...(allowOther ? { allowOther: true } : {}),
    })
  }
  return fields
}

function mapCodexAnswers(
  fields: AgentQuestionField[],
  response: AgentQuestionResponse
): Record<string, { answers: string[] }> {
  const out: Record<string, { answers: string[] }> = {}
  if (response.action !== 'accept') return out
  const content = normalizeQuestionValuesForSubmit(fields, response.content ?? {})
  for (const field of fields) {
    const val = content[field.key]
    if (Array.isArray(val)) {
      const answers = val
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
      if (answers.length > 0) {
        out[field.key] = { answers }
      }
    } else if (val !== undefined && val !== null && String(val).length > 0) {
      out[field.key] = { answers: [String(val)] }
    } else if (field.options && field.options.length > 0) {
      out[field.key] = { answers: [field.options[0].label] }
    }
  }
  return out
}

function extractTextFromAgentMessageItem(item: Record<string, unknown>): string {
  if (typeof item.text === 'string') return item.text
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part
        if (isRecord(part) && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  return ''
}

function extractUsageFromNotification(params: unknown): AgentUsageSnapshot | undefined {
  if (!isRecord(params)) return undefined
  const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : params
  const last = isRecord(tokenUsage.last) ? tokenUsage.last : isRecord(tokenUsage.total) ? tokenUsage.total : tokenUsage
  const inputTokens =
    typeof last.inputTokens === 'number'
      ? last.inputTokens
      : typeof last.promptTokens === 'number'
        ? last.promptTokens
        : undefined
  const outputTokens =
    typeof last.outputTokens === 'number'
      ? last.outputTokens
      : typeof last.completionTokens === 'number'
        ? last.completionTokens
        : undefined
  const totalTokens =
    typeof last.totalTokens === 'number'
      ? last.totalTokens
      : inputTokens !== undefined || outputTokens !== undefined
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined
  }
  const cachedTokens =
    typeof last.cachedInputTokens === 'number'
      ? last.cachedInputTokens
      : typeof last.cacheReadTokens === 'number'
        ? last.cacheReadTokens
        : undefined
  const contextWindow =
    typeof tokenUsage.modelContextWindow === 'number'
      ? tokenUsage.modelContextWindow
      : typeof params.modelContextWindow === 'number'
        ? params.modelContextWindow
        : undefined
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens: totalTokens ?? 0,
    ...(cachedTokens !== undefined ? { cachedInputTokens: cachedTokens } : {}),
    ...(contextWindow !== undefined ? { contextMaxTokens: contextWindow } : {}),
    updatedAt: Date.now(),
  }
}

const CODEX_SETUP_TIMEOUT_MS = 35_000
const CODEX_CANCEL_TIMEOUT_MS = 1_500

function createCodexAbortError(message = 'Cancelled'): Error {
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
  void promise.catch(() => undefined)
  if (signal.aborted) {
    return Promise.reject(createCodexAbortError())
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
      reject(createCodexAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error(`${timeoutLabel ?? 'Codex 请求'} 超时 (${timeoutMs}ms)`))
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

export const defaultCodexConnectionFactory: CodexConnectionFactory = async (
  _id,
  config,
  handlers
) => {
  const command = config.command?.trim() || 'codex'
  const args = Array.isArray(config.args) && config.args.length > 0 ? config.args : ['app-server']
  const cwd = resolveAbsoluteCwd(config.cwd)
  const env = resolveSpawnEnv(config.env)

  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: process.platform === 'win32',
  })

  let nextId = 1
  let closed = false
  let exitNotified = false
  let stdoutBuf = ''
  let stderrBuf = ''
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>()

  const notifyExitOnce = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exitNotified) return
    exitNotified = true
    for (const listener of exitListeners) listener(code, signal)
  }

  const writeJson = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin || child.stdin.destroyed) return
    child.stdin.write(`${JSON.stringify(payload)}\n`)
  }

  const failPending = (err: Error) => {
    for (const [reqId, p] of pending.entries()) {
      pending.delete(reqId)
      p.reject(err)
    }
  }

  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: JsonRpcMessage
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage
    } catch {
      return
    }
    if (!isRecord(msg)) return

    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string'
    const hasMethod = typeof msg.method === 'string'

    if (hasId && hasMethod) {
      const reqId = msg.id as number | string
      const reqMethod = msg.method as string
      Promise.resolve(handlers.onRequest(reqMethod, msg.params, reqId))
        .then((result) => {
          writeJson({ jsonrpc: '2.0', id: reqId, result: result ?? {} })
        })
        .catch((err) => {
          writeJson({
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          })
        })
      return
    }

    if (hasMethod) {
      handlers.onNotification(msg.method as string, msg.params)
      return
    }

    if (hasId && typeof msg.id === 'number') {
      const waiter = pending.get(msg.id)
      if (!waiter) return
      pending.delete(msg.id)
      const errObj = isRecord(msg.error) ? msg.error : null
      if (errObj) {
        const msgText =
          typeof errObj.message === 'string' && errObj.message
            ? errObj.message
            : `Codex RPC error ${String(errObj.code ?? '')}`
        waiter.reject(new Error(msgText))
      } else {
        waiter.resolve(msg.result)
      }
    }
  }

  child.stdout.on('data', (chunk: Buffer | string) => {
    stdoutBuf += chunk.toString()
    let nlIdx = stdoutBuf.indexOf('\n')
    while (nlIdx >= 0) {
      const line = stdoutBuf.slice(0, nlIdx)
      stdoutBuf = stdoutBuf.slice(nlIdx + 1)
      handleLine(line)
      nlIdx = stdoutBuf.indexOf('\n')
    }
  })

  child.stderr.on('data', (chunk: Buffer | string) => {
    stderrBuf += chunk.toString()
    if (stderrBuf.length > STDERR_BUFFER_LIMIT) {
      stderrBuf = stderrBuf.slice(stderrBuf.length - STDERR_BUFFER_LIMIT)
    }
  })

  child.on('exit', (code, signal) => {
    closed = true
    const tail = stderrBuf.trim()
    failPending(
      new Error(
        `Codex app-server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `\n${tail}` : ''}`
      )
    )
    notifyExitOnce(code, signal)
  })

  child.on('error', (err) => {
    closed = true
    failPending(err)
    notifyExitOnce(null, null)
  })

  return {
    get pid() {
      return child.pid
    },
    request<T = unknown>(method: string, params?: unknown): Promise<T> {
      if (closed) {
        return Promise.reject(new Error('Codex app-server connection is closed'))
      }
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: (v) => resolve(v as T),
          reject,
        })
        writeJson({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        })
      })
    },
    notify(method: string, params?: unknown): void {
      writeJson({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      })
    },
    close(): void {
      if (closed) return
      closed = true
      failPending(new Error('Codex app-server connection closed'))
      killProcessTree(child.pid, child)
    },
    getStderrTail(): string {
      return stderrBuf.trim()
    },
    onExit(listener) {
      exitListeners.add(listener)
    },
  }
}

export const CODEX_MODES: ProviderModeOption[] = [
  {
    id: 'read-only',
    label: '只读模式',
    desc: '仅允许读取分析工作区，修改与命令需审批确认',
    icon: 'Shield',
    colorTier: 'safe',
    permissionTier: 'safe',
    isUnattended: false,
  },
  {
    id: 'auto',
    label: '默认权限',
    desc: '工作区内可编辑与运行命令，越界或高危操作需审批',
    icon: 'Shield',
    colorTier: 'moderate',
    permissionTier: 'moderate',
    isUnattended: false,
  },
  {
    id: 'auto-review',
    label: '自动审核',
    desc: '工作区可写权限，常规审批交由自动审核子智能体评估',
    icon: 'ShieldCheck',
    colorTier: 'moderate',
    permissionTier: 'moderate',
    isUnattended: false,
  },
  {
    id: 'full-access',
    label: '完全访问',
    desc: '无审批限制执行文件修改、命令与网络操作',
    icon: 'ShieldOff',
    colorTier: 'dangerous',
    permissionTier: 'dangerous',
    isUnattended: true,
  },
]

const CODEX_MODE_PRESETS: Record<
  string,
  {
    approvalPolicy: string
    sandbox: string
    approvalsReviewer: 'user' | 'auto_review'
    sandboxPolicy: Record<string, unknown>
  }
> = {
  'read-only': {
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    approvalsReviewer: 'user',
    sandboxPolicy: { type: 'readOnly' },
  },
  auto: {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    approvalsReviewer: 'user',
    sandboxPolicy: {
      type: 'workspaceWrite',
      networkAccess: false,
      writableRoots: [],
    },
  },
  'auto-review': {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    approvalsReviewer: 'auto_review',
    sandboxPolicy: {
      type: 'workspaceWrite',
      networkAccess: false,
      writableRoots: [],
    },
  },
  'full-access': {
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    approvalsReviewer: 'user',
    sandboxPolicy: { type: 'dangerFullAccess' },
  },
}

export function parseCodexRateLimitsQuota(
  resp: unknown,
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
  const rec = isRecord(resp) ? resp : {}
  const byId = isRecord(rec.rateLimitsByLimitId) ? rec.rateLimitsByLimitId : null
  const snapshots: Array<{ limitId: string; snap: Record<string, unknown> }> = []
  if (byId) {
    for (const [k, v] of Object.entries(byId)) {
      if (isRecord(v)) snapshots.push({ limitId: k, snap: v })
    }
  } else if (isRecord(rec.rateLimits)) {
    snapshots.push({
      limitId: typeof rec.rateLimits.limitId === 'string' ? rec.rateLimits.limitId : 'codex',
      snap: rec.rateLimits,
    })
  } else if (isRecord(rec.primary) || isRecord(rec.secondary)) {
    snapshots.push({ limitId: 'codex', snap: rec })
  }

  const formatWindow = (mins?: number): string | undefined => {
    if (typeof mins !== 'number' || !Number.isFinite(mins) || mins <= 0) return undefined
    if (mins >= 10000 && mins % 10080 === 0) {
      const w = mins / 10080
      return w === 1 ? 'weekly' : `${w}w`
    }
    if (mins >= 1440 && mins % 1440 === 0) return `${mins / 1440}d`
    if (mins >= 60 && mins % 60 === 0) return `${mins / 60}h`
    return `${mins}m`
  }

  const buckets: QuotaBucketItem[] = []
  let planType: string | undefined
  for (const { limitId, snap } of snapshots) {
    if (!planType && typeof snap.planType === 'string' && snap.planType.trim()) {
      planType = snap.planType.trim()
    }
    const entries: Array<{ slot: 'primary' | 'secondary'; obj: unknown }> = [
      { slot: 'primary', obj: snap.primary },
      { slot: 'secondary', obj: snap.secondary },
    ]
    for (const { slot, obj } of entries) {
      if (!isRecord(obj)) continue
      const usedPct =
        typeof obj.usedPercent === 'number' && Number.isFinite(obj.usedPercent)
          ? obj.usedPercent
          : undefined
      const remainingPercent =
        usedPct !== undefined ? Math.round(Math.max(0, Math.min(100, 100 - usedPct)) * 10) / 10 : undefined
      const mins =
        typeof obj.windowDurationMins === 'number' ? obj.windowDurationMins : undefined
      const win = formatWindow(mins)
      const resetAt =
        typeof obj.resetsAt === 'number' && Number.isFinite(obj.resetsAt)
          ? new Date(obj.resetsAt * 1000).toISOString()
          : typeof obj.resetsAt === 'string' && obj.resetsAt.trim()
            ? obj.resetsAt.trim()
            : undefined
      const label =
        win === 'weekly'
          ? 'Weekly Limit Remaining'
          : win === '5h'
            ? 'Five Hour Limit Remaining'
            : win
              ? `${win} Limit Remaining`
              : `${slot === 'primary' ? 'Primary' : 'Secondary'} Limit Remaining`
      buckets.push({
        id: `${limitId}-${slot}`,
        label,
        group: limitId,
        ...(win ? { window: win } : {}),
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        ...(resetAt ? { resetAt } : {}),
      })
    }

    const credits = isRecord(snap.credits) ? snap.credits : null
    if (credits) {
      const unlimited = Boolean(credits.unlimited)
      const balance =
        typeof credits.balance === 'number'
          ? String(credits.balance)
          : typeof credits.balance === 'string' && credits.balance.trim()
            ? credits.balance.trim()
            : undefined
      if (unlimited || balance !== undefined) {
        buckets.push({
          id: `${limitId}-credits`,
          label: 'Credits',
          group: limitId,
          remainingText: unlimited ? 'Unlimited' : balance,
        })
      }
    }
  }

  if (buckets.length === 0) {
    return {
      ...base,
      status: 'error',
      buckets: [],
      ...(planType ? { planType } : {}),
      error: '未返回可用额度窗口信息',
    }
  }

  const pctParts = buckets
    .filter((b) => b.remainingPercent !== undefined)
    .map((b) => `${b.window || b.label} ${Math.round(b.remainingPercent!)}%`)
  const creditPart = buckets.find((b) => b.remainingText)?.remainingText
  const summary = [...pctParts, ...(creditPart ? [`Credits ${creditPart}`] : [])].join(' · ')

  return {
    ...base,
    status: 'ok',
    ...(planType ? { planType } : {}),
    ...(summary ? { summary } : {}),
    buckets,
  }
}

export class CodexRuntimeAdapter implements AgentRuntimeAdapter {
  readonly id: string
  readonly label: string
  readonly kind = 'external' as const

  private readonly config: AgentExternalRuntimeConfig
  private readonly permissionBridge?: AcpPermissionBridge
  private readonly questionBridge?: AcpQuestionBridge
  private readonly connectionFactory: CodexConnectionFactory
  private readonly onDiscoveryUpdate?: (snapshot: ProviderDiscoveryCacheEntry) => void
  private readonly onModeEvent?: (ev: Extract<AgentEvent, { type: 'mode-updated' }>) => void
  private readonly threadMap = new Map<string, string>() // localSessionId -> threadId
  private readonly sessionMcpTools = new Map<string, Set<string>>() // localSessionId -> MCP tool names
  private readonly pendingModeBySession = new Map<string, string>() // localSessionId -> modeId
  private readonly activeRunByThread = new Map<string, ActiveCodexRun>()
  private readonly activeThreadByRun = new Map<string, string>()
  private readonly toolStartedAt = new Map<string, number>()
  private conn: CodexConnectionLike | null = null
  private connectPromise: Promise<CodexConnectionLike> | null = null
  private cachedModels: CodexModelEntry[] | null = null
  private cachedDefaultModel: string | undefined
  private cachedCurrentMode = 'auto'
  private cachedReasoningByModel: Record<string, ProviderReasoningSnapshot> = {}

  constructor(opts: {
    id: string
    config: AgentExternalRuntimeConfig
    permissionBridge?: AcpPermissionBridge
    questionBridge?: AcpQuestionBridge
    connectionFactory?: CodexConnectionFactory
    onDiscoveryUpdate?: (snapshot: ProviderDiscoveryCacheEntry) => void
    onModeEvent?: (ev: Extract<AgentEvent, { type: 'mode-updated' }>) => void
  }) {
    this.id = opts.id
    this.config = opts.config
    this.label = opts.config.label?.trim() || 'Codex'
    this.permissionBridge = opts.permissionBridge
    this.questionBridge = opts.questionBridge
    this.connectionFactory = opts.connectionFactory ?? defaultCodexConnectionFactory
    this.onDiscoveryUpdate = opts.onDiscoveryUpdate
    this.onModeEvent = opts.onModeEvent
  }

  hydrateFromCache(entry: ProviderDiscoveryCacheEntry | null): void {
    if (!entry) return
    if (entry.models.length > 0) {
      this.cachedModels = entry.models.map((m) => {
        const rs = entry.reasoningByModel?.[m.id]
        return {
          id: m.id,
          displayName: m.label,
          isDefault: entry.currentModel ? m.id === entry.currentModel : false,
          defaultReasoningEffort: rs?.current,
          supportedReasoningEfforts: rs?.options
            .filter((r) => r.id !== 'default')
            .map((r) => ({ reasoningEffort: r.id, description: r.desc })),
        }
      })
    }
    if (entry.currentModel) this.cachedDefaultModel = entry.currentModel
    if (entry.currentMode && entry.currentMode in CODEX_MODE_PRESETS) {
      this.cachedCurrentMode = entry.currentMode
    }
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
  }

  getDiscoverySnapshot(): ProviderDiscoveryCacheEntry | null {
    const entries = this.cachedModels
    if (!entries || entries.length === 0) return null
    const reasoningByModel: Record<string, ProviderReasoningSnapshot> = {}
    for (const m of entries) {
      const options = buildCodexReasoningOptions(m)
      reasoningByModel[m.id] = {
        options,
        ...(m.defaultReasoningEffort ? { current: m.defaultReasoningEffort } : {}),
      }
    }
    const defaultModel =
      this.cachedDefaultModel ?? entries.find((m) => m.isDefault)?.id ?? entries[0]?.id
    const defaultReasoning = defaultModel ? reasoningByModel[defaultModel] : undefined
    return {
      providerKind: 'acp',
      providerId: this.id,
      models: entries.map((m) => ({ id: m.id, label: m.displayName || m.id })),
      source: 'acp',
      ...(defaultModel ? { currentModel: defaultModel } : {}),
      modes: CODEX_MODES.map((m) => ({ ...m })),
      currentMode: this.cachedCurrentMode,
      modeMechanism: 'codex-mode',
      ...(defaultReasoning && defaultReasoning.options.length > 0
        ? {
            reasoningOptions: defaultReasoning.options.map((r) => ({ ...r })),
            ...(defaultReasoning.current !== undefined
              ? { currentReasoning: defaultReasoning.current }
              : {}),
          }
        : {}),
      ...(Object.keys(reasoningByModel).length > 0 ? { reasoningByModel } : {}),
      updatedAt: Date.now(),
    }
  }

  listSlashCommands(): AgentSlashCommand[] {
    return []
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

  private async handleServerRequest(
    method: string,
    params: unknown
  ): Promise<unknown> {
    const rec = isRecord(params) ? params : {}
    const threadId = typeof rec.threadId === 'string' ? rec.threadId : ''
    const active = threadId ? this.activeRunByThread.get(threadId) : undefined

    if (method === 'item/commandExecution/requestApproval') {
      if (!this.permissionBridge || !active) {
        return { decision: 'decline' }
      }
      const command =
        typeof rec.command === 'string'
          ? rec.command
          : Array.isArray(rec.command)
            ? rec.command.join(' ')
            : ''
      const args = {
        command,
        ...(typeof rec.cwd === 'string' ? { cwd: rec.cwd } : {}),
        ...(typeof rec.reason === 'string' ? { reason: rec.reason } : {}),
      }
      const itemId = typeof rec.itemId === 'string' && rec.itemId ? rec.itemId : `codex-cmd-${Date.now().toString(36)}`
      const decision = await this.permissionBridge({
        sessionId: active.localSessionId,
        runId: active.runId,
        runtimeId: this.id,
        toolCallId: itemId,
        toolName: 'shell',
        args,
        summary: command ? `Codex 命令审批: ${command}` : 'Codex 命令审批',
      })
      return { decision: mapCodexDecision(decision) }
    }

    if (method === 'item/fileChange/requestApproval') {
      if (!this.permissionBridge || !active) {
        return { decision: 'decline' }
      }
      const reason = typeof rec.reason === 'string' ? rec.reason : ''
      const args = {
        ...(reason ? { reason } : {}),
        ...(rec.changes ? { changes: rec.changes } : {}),
      }
      const itemId = typeof rec.itemId === 'string' && rec.itemId ? rec.itemId : `codex-file-${Date.now().toString(36)}`
      const decision = await this.permissionBridge({
        sessionId: active.localSessionId,
        runId: active.runId,
        runtimeId: this.id,
        toolCallId: itemId,
        toolName: 'apply_patch',
        args,
        summary: reason ? `Codex 文件修改审批: ${reason}` : 'Codex 文件修改审批',
      })
      return { decision: mapCodexDecision(decision) }
    }

    if (method === 'item/tool/requestUserInput' || method === 'tool/requestUserInput') {
      if (!this.questionBridge || !active) {
        return { answers: {} }
      }
      const fields = buildQuestionFieldsFromCodex(rec.questions)
      const response = await this.questionBridge({
        sessionId: active.localSessionId,
        runId: active.runId,
        runtimeId: this.id,
        message:
          fields.length > 1
            ? 'Codex 需要你确认以下问题'
            : fields[0]?.label || 'Codex 需要你的确认',
        mode: 'form',
        fields,
      })
      return { answers: mapCodexAnswers(fields, response) }
    }

    return {}
  }

  private handleNotification(method: string, params: unknown): void {
    const rec = isRecord(params) ? params : {}
    const threadId = typeof rec.threadId === 'string' ? rec.threadId : ''
    const active = threadId ? this.activeRunByThread.get(threadId) : undefined
    if (!active || active.settled) return
    const ts = Date.now()

    if (method === 'item/agentMessage/delta') {
      const delta = typeof rec.delta === 'string' ? rec.delta : ''
      if (delta) {
        active.emittedText = true
        active.emit({
          type: 'text-delta',
          sessionId: active.localSessionId,
          runId: active.runId,
          delta,
          ts,
        })
      }
      return
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof rec.delta === 'string' ? rec.delta : ''
      if (delta) {
        active.emit({
          type: 'reasoning-delta',
          sessionId: active.localSessionId,
          runId: active.runId,
          delta,
          ts,
        })
      }
      return
    }

    if (method === 'item/started') {
      const item = isRecord(rec.item) ? rec.item : null
      if (!item || typeof item.type !== 'string' || !CODEX_TOOL_ITEM_TYPES.has(item.type)) return
      const info = extractCodexItemMeta(item, item.type)
      const meta = deriveToolCallMeta(info.name, info.input, {
        acpKind: info.kindHint ?? null,
        title: info.title,
      })
      const detail = buildToolCallDetail({
        name: info.name,
        kind: meta.kind,
        args: info.input,
      })
      this.toolStartedAt.set(`${threadId}:${info.itemId}`, ts)
      const toolCall: AgentToolCallRecord = {
        id: info.itemId,
        name: info.name,
        source: 'acp',
        risk: riskFromToolKind(meta.kind),
        kind: meta.kind,
        ...(info.title ? { title: info.title } : {}),
        ...(meta.summary ? { summary: meta.summary } : {}),
        ...(detail ? { detail } : {}),
        args: info.input,
        status: 'running',
      }
      active.emit({
        type: 'tool-call',
        sessionId: active.localSessionId,
        runId: active.runId,
        step: 1,
        toolCall,
        ts,
      })
      return
    }

    if (method === 'item/completed') {
      const item = isRecord(rec.item) ? rec.item : null
      if (!item || typeof item.type !== 'string') return
      if (item.type === 'agentMessage') {
        if (!active.emittedText) {
          const text = extractTextFromAgentMessageItem(item)
          if (text) {
            active.emittedText = true
            active.emit({
              type: 'text-delta',
              sessionId: active.localSessionId,
              runId: active.runId,
              delta: text,
              ts,
            })
          }
        }
        return
      }
      if (!CODEX_TOOL_ITEM_TYPES.has(item.type)) return
      const info = extractCodexItemMeta(item, item.type)
      const statusStr = typeof item.status === 'string' ? item.status.toLowerCase() : 'completed'
      const failed = statusStr === 'failed' || statusStr === 'error'
      const startedAt = this.toolStartedAt.get(`${threadId}:${info.itemId}`) ?? ts
      this.toolStartedAt.delete(`${threadId}:${info.itemId}`)
      const meta = deriveToolCallMeta(info.name, info.input, {
        acpKind: info.kindHint ?? null,
        title: info.title,
      })
      const detail = buildToolCallDetail({
        name: info.name,
        kind: meta.kind,
        args: info.input,
        result: info.output,
      })
      const errorText =
        typeof item.error === 'string'
          ? item.error
          : isRecord(item.error) && typeof item.error.message === 'string'
            ? item.error.message
            : undefined
      active.emit({
        type: 'tool-result',
        sessionId: active.localSessionId,
        runId: active.runId,
        step: 1,
        toolCallId: info.itemId,
        toolName: info.name,
        ok: !failed,
        result: failed ? undefined : (info.output ?? undefined),
        error: failed ? (errorText || 'Codex 工具执行失败') : undefined,
        ...(detail ? { detail } : {}),
        durationMs: Math.max(0, ts - startedAt),
        ts,
      })
      return
    }

    if (method === 'thread/tokenUsage/updated') {
      const usage = extractUsageFromNotification(params)
      if (usage) {
        active.usage = usage
        active.emit({
          type: 'usage-updated',
          sessionId: active.localSessionId,
          runId: active.runId,
          runtimeId: this.id,
          usage,
          ts,
        })
      }
      return
    }

    if (method === 'turn/completed') {
      const turn = isRecord(rec.turn) ? rec.turn : rec
      const status = typeof turn.status === 'string' ? turn.status.toLowerCase() : 'completed'
      const errObj = isRecord(turn.error) ? turn.error : null
      const errMsg =
        (typeof errObj?.message === 'string' && errObj.message) ||
        (typeof turn.error === 'string' && turn.error) ||
        'Codex run failed'

      active.settled = true
      this.activeRunByThread.delete(threadId)
      this.activeThreadByRun.delete(active.runId)

      if (status === 'interrupted' || status === 'cancelled' || status === 'canceled') {
        active.emit({
          type: 'run-cancelled',
          sessionId: active.localSessionId,
          runId: active.runId,
          runtimeId: this.id,
          ts,
        })
      } else if (status === 'failed' || status === 'error') {
        active.emit({
          type: 'run-error',
          sessionId: active.localSessionId,
          runId: active.runId,
          runtimeId: this.id,
          error: errMsg,
          ts,
        })
      } else {
        active.emit({
          type: 'run-done',
          sessionId: active.localSessionId,
          runId: active.runId,
          runtimeId: this.id,
          finalText: '',
          steps: 1,
          ts,
        })
      }
      active.resolveDone()
    }
  }

  private async ensureConnection(): Promise<CodexConnectionLike> {
    if (this.conn) return this.conn
    if (this.connectPromise) return this.connectPromise

    this.connectPromise = (async () => {
      const conn = await this.connectionFactory(this.id, this.config, {
        onNotification: (method, params) => this.handleNotification(method, params),
        onRequest: (method, params) => this.handleServerRequest(method, params),
      })
      conn.onExit?.(() => {
        if (this.conn === conn) {
          this.conn = null
          this.threadMap.clear()
          this.sessionMcpTools.clear()
        }
        for (const [threadId, active] of Array.from(this.activeRunByThread.entries())) {
          if (active.settled) continue
          active.settled = true
          this.activeRunByThread.delete(threadId)
          this.activeThreadByRun.delete(active.runId)
          active.emit({
            type: 'run-error',
            sessionId: active.localSessionId,
            runId: active.runId,
            runtimeId: this.id,
            error: 'Codex app-server 连接意外断开',
            ts: Date.now(),
          })
          active.resolveDone()
        }
      })
      await conn.request('initialize', {
        clientInfo: CODEX_CLIENT_INFO,
        capabilities: { experimentalApi: true },
      })
      await conn.notify('initialized', {})
      this.conn = conn
      return conn
    })()

    try {
      return await this.connectPromise
    } finally {
      this.connectPromise = null
    }
  }

  private async fetchModelEntries(conn: CodexConnectionLike): Promise<CodexModelEntry[]> {
    const byId = new Map<string, CodexModelEntry>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
      const resp = await conn.request<unknown>('model/list', cursor ? { cursor } : {})
      const rec = isRecord(resp) ? resp : {}
      const data = Array.isArray(rec.data) ? rec.data : []
      for (const raw of data) {
        if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim()) continue
        const id = raw.id.trim()
        byId.set(id, {
          id,
          displayName: typeof raw.displayName === 'string' ? raw.displayName : undefined,
          isDefault: Boolean(raw.isDefault),
          defaultReasoningEffort:
            typeof raw.defaultReasoningEffort === 'string' ? raw.defaultReasoningEffort : undefined,
          supportedReasoningEfforts: Array.isArray(raw.supportedReasoningEfforts)
            ? (raw.supportedReasoningEfforts as CodexReasoningEffortEntry[])
            : undefined,
        })
      }
      const nextCursor = typeof rec.nextCursor === 'string' && rec.nextCursor ? rec.nextCursor : undefined
      if (!nextCursor || seenCursors.has(nextCursor)) break
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    const entries = Array.from(byId.values())
    this.cachedModels = entries
    this.cachedDefaultModel = entries.find((m) => m.isDefault)?.id ?? entries[0]?.id
    const nextReasoningByModel: Record<string, ProviderReasoningSnapshot> = {}
    for (const m of entries) {
      const options = buildCodexReasoningOptions(m)
      nextReasoningByModel[m.id] = {
        options,
        ...(m.defaultReasoningEffort ? { current: m.defaultReasoningEffort } : {}),
      }
    }
    this.cachedReasoningByModel = nextReasoningByModel
    return entries
  }

  async testConnection(): Promise<AcpTestResult> {
    const avail = await this.isAvailable()
    if (!avail.ok) {
      return { ok: false, error: avail.reason ?? `${this.label} 不可用` }
    }
    let probe: CodexConnectionLike | null = null
    try {
      probe = await this.connectionFactory(this.id, this.config, {
        onNotification: () => undefined,
        onRequest: async () => ({}),
      })
      const init = await probe.request<unknown>('initialize', {
        clientInfo: CODEX_CLIENT_INFO,
        capabilities: { experimentalApi: true },
      })
      await probe.notify('initialized', {})
      const rec = isRecord(init) ? init : {}
      return {
        ok: true,
        agentName:
          typeof rec.userAgent === 'string' && rec.userAgent.trim()
            ? rec.userAgent.trim()
            : 'codex app-server',
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      probe?.close()
    }
  }

  async listModels(opts?: { refresh?: boolean; modelId?: string }): Promise<ProviderModelsResponse> {
    const avail = await this.isAvailable()
    if (!avail.ok) {
      return {
        models: [{ id: 'default', label: '默认模型（跟随 Codex 配置）' }],
        source: 'catalog',
        error: avail.reason,
      }
    }

    try {
      const fromCache = !opts?.refresh && Boolean(this.cachedModels && this.cachedModels.length > 0)
      let entries = fromCache ? this.cachedModels : null
      if (!entries) {
        const conn = await this.ensureConnection()
        entries = await this.fetchModelEntries(conn)
      }
      if (entries.length === 0) {
        return {
          models: [{ id: 'default', label: '默认模型（跟随 Codex 配置）' }],
          source: 'catalog',
          modes: CODEX_MODES.map((m) => ({ ...m })),
          currentMode: this.cachedCurrentMode,
        }
      }
      const models: ProviderModelOption[] = entries.map((m) => ({
        id: m.id,
        label: m.displayName || m.id,
      }))
      const targetModel =
        (opts?.modelId && opts.modelId !== 'default'
          ? entries.find((m) => m.id === opts.modelId)
          : undefined) ??
        entries.find((m) => m.isDefault) ??
        entries[0]
      const reasoningByModel: Record<string, ProviderReasoningSnapshot> = {}
      for (const m of entries) {
        const cached = Object.prototype.hasOwnProperty.call(this.cachedReasoningByModel, m.id)
          ? this.cachedReasoningByModel[m.id]
          : undefined
        const options = cached
          ? cached.options.map((r) => ({ ...r }))
          : buildCodexReasoningOptions(m)
        const current = cached ? cached.current : m.defaultReasoningEffort
        reasoningByModel[m.id] = {
          options,
          ...(current !== undefined ? { current } : {}),
        }
      }
      const targetSnap = targetModel ? reasoningByModel[targetModel.id] : undefined
      const reasoningOptions = targetSnap?.options ?? []
      const currentReasoning = targetSnap?.current
      return {
        models,
        source: 'acp',
        ...(this.cachedDefaultModel ? { currentModel: this.cachedDefaultModel } : {}),
        modes: CODEX_MODES.map((m) => ({ ...m })),
        currentMode: this.cachedCurrentMode,
        ...(reasoningOptions.length > 0
          ? {
              reasoningOptions,
              ...(currentReasoning !== undefined ? { currentReasoning } : {}),
            }
          : {}),
        ...(Object.keys(reasoningByModel).length > 0 ? { reasoningByModel } : {}),
        ...(fromCache ? { cached: true } : {}),
      }
    } catch (err) {
      return {
        models: [{ id: 'default', label: '默认模型（跟随 Codex 配置）' }],
        source: 'catalog',
        modes: CODEX_MODES.map((m) => ({ ...m })),
        currentMode: this.cachedCurrentMode,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async setSessionMode(
    localSessionId: string,
    modeId: string
  ): Promise<{ ok: boolean; currentMode?: string; modes?: ProviderModeOption[]; error?: string }> {
    const cleanMode = modeId.trim()
    if (!(cleanMode in CODEX_MODE_PRESETS)) {
      return { ok: false, error: `不支持的 Codex 模式: ${cleanMode}` }
    }
    this.cachedCurrentMode = cleanMode
    if (localSessionId) {
      this.pendingModeBySession.set(localSessionId, cleanMode)
    }
    return {
      ok: true,
      currentMode: cleanMode,
      modes: CODEX_MODES.map((m) => ({ ...m })),
    }
  }

  async sendTurn(
    req: {
      sessionId: string
      runId: string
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

    let threadId: string | undefined
    let isNewThread = false
    let attachedHostMcp = false
    let turnId: string | null = null
    let cancelledEmitted = false

    const onAbort = () => {
      if (threadId && turnId && this.conn) {
        void this.conn.request('turn/interrupt', { threadId, turnId }).catch(() => undefined)
      }
      const active = threadId ? this.activeRunByThread.get(threadId) : undefined
      if (active && !active.settled) {
        active.settled = true
        if (this.activeRunByThread.get(threadId!) === active) {
          this.activeRunByThread.delete(threadId!)
        }
        this.activeThreadByRun.delete(active.runId)
        if (!cancelledEmitted) {
          cancelledEmitted = true
          active.emit({
            type: 'run-cancelled',
            sessionId: active.localSessionId,
            runId: active.runId,
            runtimeId: this.id,
            ts: Date.now(),
          })
        }
        active.resolveDone()
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const conn = await raceWithAbort(
        this.ensureConnection(),
        signal,
        CODEX_SETUP_TIMEOUT_MS,
        'Codex 连接'
      )
      if (signal.aborted) {
        emit({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
        return
      }

      const cwd = resolveAbsoluteCwd(req.workspaceCwd?.trim() ? req.workspaceCwd : this.config.cwd)
      threadId = this.threadMap.get(req.sessionId)
      let reopenedForTools = false
      const prevMcpTools = this.sessionMcpTools.get(req.sessionId)
      if (
        threadId &&
        req.mcpToolNames?.includes('session__report_to_router') &&
        prevMcpTools &&
        !prevMcpTools.has('session__report_to_router')
      ) {
        this.threadMap.delete(req.sessionId)
        this.sessionMcpTools.delete(req.sessionId)
        threadId = undefined
        reopenedForTools = true
      }

      const explicitModel = req.model && req.model !== 'default' ? req.model : undefined
      const explicitEffort =
        req.reasoningEffort && req.reasoningEffort !== 'default' ? req.reasoningEffort : undefined
      let effectiveMode =
        req.modeId && req.modeId !== 'default'
          ? req.modeId.trim()
          : this.pendingModeBySession.get(req.sessionId)
      if (req.disallowUnattendedMode && effectiveMode === 'full-access') {
        effectiveMode = 'auto'
      }
      const modePreset = effectiveMode ? CODEX_MODE_PRESETS[effectiveMode] : undefined
      if (effectiveMode && modePreset && !req.disallowUnattendedMode) {
        this.pendingModeBySession.set(req.sessionId, effectiveMode)
        this.cachedCurrentMode = effectiveMode
      }

      if (!threadId) {
        isNewThread = true
        const innerConfig: Record<string, unknown> = {}
        const mcpServers = req.mcpServers ?? []
        if (mcpServers.length > 0) {
          for (const srv of mcpServers) {
            if (!srv?.name || !srv?.url) continue
            innerConfig[`mcp_servers.${srv.name}`] = toCodexMcpServerConfig(srv)
            if (srv.name === HOST_MCP_SERVER_NAME) attachedHostMcp = true
          }
        }
        const trimmedSystemPrompt = req.systemPrompt?.trim()
        const developerInstructions = trimmedSystemPrompt
          ? `${trimmedSystemPrompt}${
              attachedHostMcp
                ? `\n\n[MCP 工具名映射] 宿主已通过 ${HOST_MCP_SERVER_NAME} MCP 服务注入允许的宿主工具。因工具名限制，宿主工具名中的 "." 已映射为 "__"（例如 router.workspace.list -> router__workspace__list 或 mcp__${HOST_MCP_SERVER_NAME}__router__workspace__list、router.comm.ask -> router__comm__ask、session.report_to_router -> session__report_to_router）。`
                : ''
            }`
          : undefined
        const startParams: Record<string, unknown> = {
          cwd,
          ...(explicitModel ? { model: explicitModel } : {}),
          ...(modePreset
            ? {
                approvalPolicy: modePreset.approvalPolicy,
                sandbox: modePreset.sandbox,
                approvalsReviewer: modePreset.approvalsReviewer,
              }
            : {}),
          ...(developerInstructions ? { developerInstructions } : {}),
          ...(Object.keys(innerConfig).length > 0 ? { config: innerConfig } : {}),
        }
        const started = await raceWithAbort(
          conn.request<unknown>('thread/start', startParams),
          signal,
          CODEX_SETUP_TIMEOUT_MS,
          'Codex thread/start'
        )
        const startedRec = isRecord(started) ? started : {}
        const threadObj = isRecord(startedRec.thread) ? startedRec.thread : null
        const newId = typeof threadObj?.id === 'string' ? threadObj.id : undefined
        if (!newId) {
          throw new Error('Codex app-server 未返回 thread.id')
        }
        threadId = newId
        this.threadMap.set(req.sessionId, threadId)
        this.sessionMcpTools.set(
          req.sessionId,
          attachedHostMcp ? new Set(req.mcpToolNames ?? []) : new Set()
        )
      }

      const prefixParts: string[] = []
      if ((isNewThread || reopenedForTools) && req.resumeContextSummary?.trim()) {
        prefixParts.push(
          `<previous_session_context>\n${req.resumeContextSummary.trim()}\n</previous_session_context>`
        )
      }
      if (!isNewThread && req.turnSystemHint?.trim()) {
        prefixParts.push(`<host_turn_context>\n${req.turnSystemHint.trim()}\n</host_turn_context>`)
      } else if (isNewThread && req.turnSystemHint?.trim()) {
        prefixParts.push(`<host_turn_context>\n${req.turnSystemHint.trim()}\n</host_turn_context>`)
      }
      const effectivePrompt =
        prefixParts.length > 0 ? `${prefixParts.join('\n\n')}\n\n${req.prompt}` : req.prompt
      const imageAttachments = (req.attachments ?? []).filter(
        (a): a is AgentResolvedImageAttachment =>
          Boolean(a && a.kind === 'image' && (a.absolutePath || a.dataBase64))
      )
      const turnInput: Array<
        | { type: 'text'; text: string }
        | { type: 'localImage'; path: string }
        | { type: 'image'; url: string }
      > = [
        {
          type: 'text',
          text:
            effectivePrompt.trim().length > 0 || imageAttachments.length === 0
              ? effectivePrompt
              : '请查看附带的图片。',
        },
      ]
      for (const img of imageAttachments) {
        if (img.absolutePath) {
          turnInput.push({ type: 'localImage', path: img.absolutePath })
        } else if (img.dataBase64) {
          turnInput.push({
            type: 'image',
            url: `data:${img.mimeType};base64,${img.dataBase64}`,
          })
        }
      }

      let resolveDone!: () => void
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve
      })
      const activeRun: ActiveCodexRun = {
        localSessionId: req.sessionId,
        runId: req.runId,
        turnId: null,
        emit,
        emittedText: false,
        settled: false,
        resolveDone,
      }
      this.activeRunByThread.set(threadId, activeRun)
      this.activeThreadByRun.set(req.runId, threadId)

      const capturedThreadId = threadId
      const rawTurnStartPromise = conn.request<unknown>('turn/start', {
        threadId: capturedThreadId,
        input: turnInput,
        cwd,
        ...(explicitModel ? { model: explicitModel } : {}),
        ...(explicitEffort ? { effort: explicitEffort } : {}),
        ...(modePreset
          ? {
              approvalPolicy: modePreset.approvalPolicy,
              sandboxPolicy: modePreset.sandboxPolicy,
              approvalsReviewer: modePreset.approvalsReviewer,
            }
          : {}),
      })
      void rawTurnStartPromise.then(
        (lateResp) => {
          if (!signal.aborted && !activeRun.settled) return
          const lateRec = isRecord(lateResp) ? lateResp : {}
          const lateTurn = isRecord(lateRec.turn) ? lateRec.turn : null
          const lateTurnId = typeof lateTurn?.id === 'string' ? lateTurn.id : null
          if (lateTurnId && !turnId) {
            void conn
              .request('turn/interrupt', { threadId: capturedThreadId, turnId: lateTurnId })
              .catch(() => undefined)
          }
        },
        () => undefined
      )
      const turnResp = await raceWithAbort(
        rawTurnStartPromise,
        signal,
        CODEX_SETUP_TIMEOUT_MS,
        'Codex turn/start'
      )
      const turnRec = isRecord(turnResp) ? turnResp : {}
      const turnObj = isRecord(turnRec.turn) ? turnRec.turn : null
      turnId = typeof turnObj?.id === 'string' ? turnObj.id : null
      activeRun.turnId = turnId

      if (signal.aborted && !activeRun.settled) {
        onAbort()
      }
      await donePromise
    } catch (err) {
      if (threadId) {
        const active = this.activeRunByThread.get(threadId)
        if (active && active.runId === req.runId) {
          if (!active.settled) {
            active.settled = true
            active.resolveDone()
          }
          this.activeRunByThread.delete(threadId)
        }
      }
      this.activeThreadByRun.delete(req.runId)
      if (signal.aborted) {
        if (!cancelledEmitted) {
          cancelledEmitted = true
          emit({
            type: 'run-cancelled',
            sessionId: req.sessionId,
            runId: req.runId,
            runtimeId: this.id,
            ts: Date.now(),
          })
        }
      } else {
        emit({
          type: 'run-error',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          error: err instanceof Error ? err.message : String(err),
          ts: Date.now(),
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  async queryQuota(): Promise<ProviderRemainingQuota | null> {
    if (!this.config.enabled || !this.config.command?.trim()) return null
    const queriedAt = Date.now()
    const deadlineMs = 12_000
    const startedAt = Date.now()
    let timer: NodeJS.Timeout | undefined
    let ephemeralConn: CodexConnectionLike | null = null
    try {
      const withDeadline = <T>(promise: Promise<T>): Promise<T> => {
        const remainingMs = Math.max(1, deadlineMs - (Date.now() - startedAt))
        return new Promise<T>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('查询 Codex 额度超时 (12000ms)')), remainingMs)
          promise.then(
            (val) => {
              if (timer) {
                clearTimeout(timer)
                timer = undefined
              }
              resolve(val)
            },
            (err) => {
              if (timer) {
                clearTimeout(timer)
                timer = undefined
              }
              reject(err)
            }
          )
        })
      }

      let conn: CodexConnectionLike | null = this.conn
      if (!conn && this.connectPromise) {
        conn = await withDeadline(this.connectPromise)
      }
      if (!conn) {
        ephemeralConn = await withDeadline(
          this.connectionFactory(this.id, this.config, {
            onNotification: () => undefined,
            onRequest: async () => ({}),
          })
        )
        await withDeadline(
          ephemeralConn.request('initialize', {
            clientInfo: CODEX_CLIENT_INFO,
            capabilities: { experimentalApi: true },
          })
        )
        await ephemeralConn.notify('initialized', {})
        conn = ephemeralConn
      }

      const resp = await withDeadline(conn.request<unknown>('account/rateLimits/read', {}))
      return parseCodexRateLimitsQuota(resp, {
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
    } finally {
      if (timer) clearTimeout(timer)
      ephemeralConn?.close()
    }
  }

  async cancel(runId: string): Promise<void> {
    const threadId = this.activeThreadByRun.get(runId)
    if (!threadId) return
    const active = this.activeRunByThread.get(threadId)
    if (active?.turnId && this.conn) {
      let timer: NodeJS.Timeout | undefined
      const interruptPromise = this.conn
        .request('turn/interrupt', { threadId, turnId: active.turnId })
        .catch(() => undefined)
      await Promise.race([
        interruptPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CODEX_CANCEL_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
      if (timer) clearTimeout(timer)
    }
  }

  async closeSession(localSessionId: string): Promise<void> {
    const threadId = this.threadMap.get(localSessionId)
    this.threadMap.delete(localSessionId)
    this.sessionMcpTools.delete(localSessionId)
    this.pendingModeBySession.delete(localSessionId)
    if (threadId && this.activeRunByThread.has(threadId)) {
      const active = this.activeRunByThread.get(threadId)
      if (active?.turnId && this.conn) {
        await this.conn
          .request('turn/interrupt', { threadId, turnId: active.turnId })
          .catch(() => undefined)
      }
    }
  }

  dispose(): void {
    const conn = this.conn
    this.conn = null
    this.threadMap.clear()
    this.sessionMcpTools.clear()
    this.pendingModeBySession.clear()
    for (const [threadId, active] of Array.from(this.activeRunByThread.entries())) {
      if (!active.settled) {
        active.settled = true
        active.resolveDone()
      }
      this.activeRunByThread.delete(threadId)
    }
    this.activeThreadByRun.clear()
    conn?.close()
  }
}
