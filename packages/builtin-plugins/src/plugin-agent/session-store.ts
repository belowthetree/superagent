import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '@superagent/host-kernel'
import {
  MAX_MEMORY_LINES,
  normalizeMemoryLine,
  type AgentApprovalRecord,
  type AgentMemoryEntry,
  type AgentSessionDetail,
  type AgentSessionMemorySnapshot,
  type AgentSessionMessage,
  type AgentSessionMeta,
  type AgentWorkspace,
  type LlmMessage,
} from '@superagent/shared'

const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/

function isValidSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id) && !id.includes('..') && !id.includes('/') && !id.includes('\\')
}

function makeTitleFromPrompt(prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, ' ')
  if (!clean) return '新对话'
  return clean.length > 28 ? `${clean.slice(0, 28)}…` : clean
}

function estimateMessageChars(msg: AgentSessionMessage): number {
  let n = (msg.content ?? '').length + (msg.reasoning ?? '').length
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      n += tc.name.length + JSON.stringify(tc.args ?? {}).length + JSON.stringify(tc.result ?? '').length
    }
  }
  return n
}

function toSummaryLine(msg: AgentSessionMessage): string {
  const roleLabel =
    msg.role === 'user' ? '用户' : msg.role === 'assistant' ? '智体' : msg.role === 'tool' ? `工具(${msg.toolName ?? 'tool'})` : '系统'
  const text = (msg.content ?? '').replace(/\s+/g, ' ').trim()
  const clipped = text.length > 180 ? `${text.slice(0, 180)}…` : text
  if (msg.role === 'assistant' && msg.toolCalls?.length) {
    const names = msg.toolCalls.map((tc) => tc.name).join(', ')
    return `- ${roleLabel}: ${clipped || '[调用工具]'} [tools: ${names}]`
  }
  return `- ${roleLabel}: ${clipped}`
}

export function toLlmMessages(messages: AgentSessionMessage[]): LlmMessage[] {
  const out: LlmMessage[] = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (msg.kind === 'summary') {
      out.push({
        role: 'system',
        content: `【历史对话摘要检查点】\n${msg.content}`,
      })
      i += 1
      continue
    }
    if (msg.kind === 'error') {
      i += 1
      continue
    }
    // 跳过没有紧邻前置匹配 assistant.toolCalls 的孤立 tool 消息（兼容旧版 ACP 提前写入或中断残留）
    if (msg.role === 'tool') {
      i += 1
      continue
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const callIds = new Set(msg.toolCalls.map((tc) => tc.id))
      const matchedById = new Map<string, AgentSessionMessage>()
      let j = i + 1
      while (j < messages.length && messages[j].role === 'tool') {
        const tMsg = messages[j]
        if (tMsg.toolCallId && callIds.has(tMsg.toolCallId) && !matchedById.has(tMsg.toolCallId)) {
          matchedById.set(tMsg.toolCallId, tMsg)
        }
        j += 1
      }
      i = j

      if (matchedById.size === 0) {
        const text = msg.content?.trim()
          ? msg.content
          : `[已执行工具: ${msg.toolCalls.map((tc) => tc.name).join(', ')}]`
        out.push({ role: 'assistant', content: text })
        continue
      }

      out.push({
        role: 'assistant',
        content: msg.content || null,
        toolCalls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args ?? {}),
          },
        })),
      })
      for (const tc of msg.toolCalls) {
        const matched = matchedById.get(tc.id)
        if (matched) {
          out.push({
            role: 'tool',
            toolCallId: tc.id,
            name: matched.toolName ?? tc.name,
            content: matched.content,
          })
        } else {
          const fallbackContent =
            tc.result !== undefined
              ? typeof tc.result === 'string'
                ? tc.result
                : JSON.stringify(tc.result)
              : JSON.stringify({
                  ok: false,
                  interrupted: true,
                  error: tc.error || '工具调用未完成或已取消',
                })
          out.push({
            role: 'tool',
            toolCallId: tc.id,
            name: tc.name,
            content: fallbackContent,
          })
        }
      }
      continue
    }
    out.push({
      role: msg.role,
      content: msg.content,
    })
    i += 1
  }
  return out
}

/**
 * 面向智体多会话（`userdata/agent/sessions/`）、自动上下文压缩检查点（保留原始历史）
 * 与透明长期记忆（`userdata/agent/memory.json`）的原子化文件持久化存储。
 */
export class AgentSessionStore {
  readonly agentDir: string
  readonly sessionsDir: string
  readonly indexPath: string
  readonly memoryPath: string
  readonly workspacesPath: string

  private writeTail: Promise<unknown> = Promise.resolve()
  private onMemoriesChanged: ((entries: AgentMemoryEntry[]) => void) | null = null

  constructor(userdataDir: string) {
    this.agentDir = path.join(userdataDir, 'agent')
    this.sessionsDir = path.join(this.agentDir, 'sessions')
    this.indexPath = path.join(this.sessionsDir, 'index.json')
    this.memoryPath = path.join(this.agentDir, 'memory.json')
    this.workspacesPath = path.join(this.agentDir, 'workspaces.json')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeTail.then(fn, fn)
    this.writeTail = task.then(() => undefined, () => undefined)
    return task
  }

  private sessionFile(sessionId: string): string {
    if (!isValidSessionId(sessionId)) {
      throw new Error(`Invalid sessionId: ${sessionId}`)
    }
    return path.join(this.sessionsDir, `${sessionId}.json`)
  }

  private async readIndex(): Promise<AgentSessionMeta[]> {
    try {
      const raw = await fsp.readFile(this.indexPath, 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as AgentSessionMeta[]) : []
    } catch {
      return []
    }
  }

  private async writeIndex(index: AgentSessionMeta[]): Promise<void> {
    const sorted = [...index].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
    await writeAtomic(this.indexPath, JSON.stringify(sorted, null, 2))
  }

  private extractMeta(detail: AgentSessionDetail): AgentSessionMeta {
    const lastVisible = [...detail.messages]
      .reverse()
      .find((m) => m.kind !== 'summary' && (m.role === 'user' || m.role === 'assistant') && m.content.trim())
    const preview = lastVisible?.content.trim().replace(/\s+/g, ' ').slice(0, 80)
    return {
      id: detail.id,
      title: detail.title,
      pinned: detail.pinned,
      ...(detail.archived ? { archived: true } : {}),
      ...(detail.archivedAt !== undefined ? { archivedAt: detail.archivedAt } : {}),
      runtimeId: detail.runtimeId,
      ...(detail.workspaceId ? { workspaceId: detail.workspaceId } : {}),
      ...(detail.unread ? { unread: true } : {}),
      ...(detail.sessionKind ? { sessionKind: detail.sessionKind } : {}),
      ...(detail.routerId ? { routerId: detail.routerId } : {}),
      ...(detail.parentRouterId ? { parentRouterId: detail.parentRouterId } : {}),
      ...(detail.subagentId ? { subagentId: detail.subagentId } : {}),
      ...(detail.subagentName ? { subagentName: detail.subagentName } : {}),
      ...(detail.providerKind ? { providerKind: detail.providerKind } : {}),
      ...(detail.providerId ? { providerId: detail.providerId } : {}),
      ...(detail.modelId ? { modelId: detail.modelId } : {}),
      ...(detail.reasoningEffort ? { reasoningEffort: detail.reasoningEffort } : {}),
      ...(detail.modeId ? { modeId: detail.modeId } : {}),
      ...(detail.tags && detail.tags.length > 0 ? { tags: detail.tags } : {}),
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      messageCount: detail.messages.filter((m) => m.kind !== 'summary' && m.kind !== 'error').length,
      lastPreview: preview,
    }
  }

  private async writeSessionUnlocked(detail: AgentSessionDetail): Promise<void> {
    const meta = this.extractMeta(detail)
    detail.messageCount = meta.messageCount
    detail.lastPreview = meta.lastPreview
    await writeAtomic(this.sessionFile(detail.id), JSON.stringify(detail, null, 2))
    const index = await this.readIndex()
    const pos = index.findIndex((item) => item.id === detail.id)
    if (pos >= 0) index[pos] = meta
    else index.push(meta)
    await this.writeIndex(index)
  }

  async listSessions(): Promise<AgentSessionMeta[]> {
    const index = await this.readIndex()
    return [...index].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
  }

  async getSession(sessionId: string): Promise<AgentSessionDetail | null> {
    try {
      const raw = await fsp.readFile(this.sessionFile(sessionId), 'utf8')
      const parsed = JSON.parse(raw) as AgentSessionDetail
      if (!parsed || typeof parsed.id !== 'string' || !Array.isArray(parsed.messages)) {
        return null
      }
      parsed.approvals ??= []
      return parsed
    } catch {
      return null
    }
  }

  async createSession(opts?: {
    title?: string
    runtimeId?: string
    workspaceId?: string
    sessionKind?: 'worker' | 'router'
    routerId?: string
    parentRouterId?: string
    subagentId?: string
    subagentName?: string
    providerKind?: 'llm' | 'acp'
    providerId?: string
    modelId?: string
    reasoningEffort?: string
    modeId?: string
    tags?: string[]
  }): Promise<AgentSessionDetail> {
    return this.enqueue(async () => {
      const now = Date.now()
      const id = `ses-${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`
      const tags = opts?.tags
        ? Array.from(new Set(opts.tags.map((t) => t.trim()).filter(Boolean)))
        : undefined
      const detail: AgentSessionDetail = {
        id,
        title: opts?.title?.trim() || '新对话',
        pinned: false,
        runtimeId: opts?.runtimeId || 'builtin',
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts?.sessionKind ? { sessionKind: opts.sessionKind } : {}),
        ...(opts?.routerId ? { routerId: opts.routerId } : {}),
        ...(opts?.parentRouterId ? { parentRouterId: opts.parentRouterId } : {}),
        ...(opts?.subagentId ? { subagentId: opts.subagentId } : {}),
        ...(opts?.subagentName ? { subagentName: opts.subagentName } : {}),
        ...(opts?.providerKind ? { providerKind: opts.providerKind } : {}),
        ...(opts?.providerId ? { providerId: opts.providerId } : {}),
        ...(opts?.modelId ? { modelId: opts.modelId } : {}),
        ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts?.modeId ? { modeId: opts.modeId } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        messages: [],
        approvals: [],
      }
      await this.writeSessionUnlocked(detail)
      return detail
    })
  }

  async appendMessage(
    sessionId: string,
    msg: Omit<AgentSessionMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: number }
  ): Promise<AgentSessionMessage> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) throw new Error(`Session not found: ${sessionId}`)
      const entry: AgentSessionMessage = {
        ...msg,
        id: msg.id ?? `msg-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        createdAt: msg.createdAt ?? Date.now(),
      }
      detail.messages.push(entry)
      detail.updatedAt = Date.now()
      if (
        entry.role === 'user' &&
        detail.title === '新对话' &&
        entry.content.trim().length > 0
      ) {
        detail.title = makeTitleFromPrompt(entry.content)
      }
      await this.writeSessionUnlocked(detail)
      return entry
    })
  }

  async updateMessage(
    sessionId: string,
    messageId: string,
    patch: Partial<Pick<AgentSessionMessage, 'content' | 'reasoning' | 'toolCalls' | 'blocks'>>
  ): Promise<AgentSessionMessage | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      const idx = detail.messages.findIndex((m) => m.id === messageId)
      if (idx < 0) return null
      const updated: AgentSessionMessage = {
        ...detail.messages[idx],
        ...patch,
      }
      detail.messages[idx] = updated
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return updated
    })
  }

  async recordApproval(sessionId: string, record: AgentApprovalRecord): Promise<void> {
    await this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return
      detail.approvals.push(record)
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
    })
  }

  async renameSession(sessionId: string, title: string): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      detail.title = title.trim() || detail.title
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async pinSession(sessionId: string, pinned: boolean): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      detail.pinned = Boolean(pinned)
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async archiveSession(sessionId: string, archived: boolean): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      if (archived) {
        detail.archived = true
        detail.archivedAt = Date.now()
        detail.pinned = false
        delete detail.unread
      } else {
        delete detail.archived
        delete detail.archivedAt
      }
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async moveSessionToWorkspace(
    sessionId: string,
    workspaceId: string | null
  ): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      if (workspaceId && workspaceId.trim()) {
        detail.workspaceId = workspaceId.trim()
      } else {
        delete detail.workspaceId
      }
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async setSessionParentRouter(sessionId: string, routerId: string): Promise<boolean> {
    const cleanRouterId = routerId.trim()
    if (!cleanRouterId) return false
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail || detail.sessionKind === 'router' || detail.parentRouterId) {
        return false
      }
      detail.parentRouterId = cleanRouterId
      await this.writeSessionUnlocked(detail)
      return true
    })
  }

  async markSessionUnread(sessionId: string, unread: boolean): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      if (unread) detail.unread = true
      else delete detail.unread
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async updateSessionMode(sessionId: string, modeId?: string): Promise<AgentSessionMeta | null> {
    const clean = modeId?.trim() || undefined
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      if (clean) detail.modeId = clean
      else delete detail.modeId
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  async updateSessionTarget(
    sessionId: string,
    patch: {
      runtimeId: string
      providerKind?: 'llm' | 'acp'
      providerId?: string
      modelId?: string
      clearModelId?: boolean
      reasoningEffort?: string
      clearReasoningEffort?: boolean
      modeId?: string
      clearModeId?: boolean
    }
  ): Promise<AgentSessionMeta | null> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return null
      detail.runtimeId = patch.runtimeId
      if (patch.providerKind) detail.providerKind = patch.providerKind
      else delete detail.providerKind
      if (patch.providerId) detail.providerId = patch.providerId
      else delete detail.providerId
      if (patch.modelId !== undefined && patch.modelId.trim()) {
        detail.modelId = patch.modelId.trim()
      } else if (patch.clearModelId) {
        delete detail.modelId
      }
      if (patch.reasoningEffort !== undefined && patch.reasoningEffort.trim()) {
        detail.reasoningEffort = patch.reasoningEffort.trim()
      } else if (patch.clearReasoningEffort) {
        delete detail.reasoningEffort
      }
      if (patch.modeId !== undefined && patch.modeId.trim()) {
        detail.modeId = patch.modeId.trim()
      } else if (patch.clearModeId) {
        delete detail.modeId
      }
      await this.writeSessionUnlocked(detail)
      return this.extractMeta(detail)
    })
  }

  // ---- 本地工作区（`userdata/agent/workspaces.json`） ----

  private async readWorkspacesUnlocked(): Promise<AgentWorkspace[]> {
    try {
      const raw = await fsp.readFile(this.workspacesPath, 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as AgentWorkspace[]) : []
    } catch {
      return []
    }
  }

  private async writeWorkspacesUnlocked(list: AgentWorkspace[]): Promise<void> {
    const sorted = [...list].sort((a, b) => {
      const ao = a.sortOrder ?? Number.MAX_SAFE_INTEGER
      const bo = b.sortOrder ?? Number.MAX_SAFE_INTEGER
      if (ao !== bo) return ao - bo
      return a.createdAt - b.createdAt
    })
    await writeAtomic(this.workspacesPath, JSON.stringify(sorted, null, 2))
  }

  async listWorkspaces(): Promise<AgentWorkspace[]> {
    const list = await this.readWorkspacesUnlocked()
    return [...list].sort((a, b) => {
      const ao = a.sortOrder ?? Number.MAX_SAFE_INTEGER
      const bo = b.sortOrder ?? Number.MAX_SAFE_INTEGER
      if (ao !== bo) return ao - bo
      return a.createdAt - b.createdAt
    })
  }

  async getWorkspace(id: string): Promise<AgentWorkspace | null> {
    const list = await this.readWorkspacesUnlocked()
    return list.find((w) => w.id === id) ?? null
  }

  async createWorkspace(input: {
    name: string
    rootPath?: string
    color?: string
    defaultRuntimeId?: string
    defaultModelId?: string
    tags?: string[]
    description?: string
    ownerRouterId?: string
  }): Promise<AgentWorkspace> {
    return this.enqueue(async () => {
      const name = input.name.trim()
      if (!name) throw new Error('工作区名称不能为空')
      const list = await this.readWorkspacesUnlocked()
      const now = Date.now()
      const tags = input.tags
        ? Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean)))
        : undefined
      const ws: AgentWorkspace = {
        id: `ws-${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        name,
        ...(input.rootPath?.trim() ? { rootPath: input.rootPath.trim() } : {}),
        ...(input.color?.trim() ? { color: input.color.trim() } : {}),
        ...(input.defaultRuntimeId?.trim() ? { defaultRuntimeId: input.defaultRuntimeId.trim() } : {}),
        ...(input.defaultModelId?.trim() ? { defaultModelId: input.defaultModelId.trim() } : {}),
        ...(tags && tags.length > 0 ? { tags } : {}),
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(input.ownerRouterId?.trim() ? { ownerRouterId: input.ownerRouterId.trim() } : {}),
        collapsed: false,
        sortOrder: list.length,
        createdAt: now,
        updatedAt: now,
      }
      list.push(ws)
      await this.writeWorkspacesUnlocked(list)
      return ws
    })
  }

  async updateWorkspace(
    id: string,
    patch: Partial<
      Pick<
        AgentWorkspace,
        | 'name'
        | 'rootPath'
        | 'color'
        | 'defaultRuntimeId'
        | 'defaultModelId'
        | 'collapsed'
        | 'sortOrder'
        | 'tags'
        | 'description'
        | 'ownerRouterId'
      >
    >
  ): Promise<AgentWorkspace | null> {
    return this.enqueue(async () => {
      const list = await this.readWorkspacesUnlocked()
      const target = list.find((w) => w.id === id)
      if (!target) return null
      if (patch.name !== undefined) {
        const clean = patch.name.trim()
        if (!clean) throw new Error('工作区名称不能为空')
        target.name = clean
      }
      if (patch.rootPath !== undefined) {
        if (patch.rootPath.trim()) target.rootPath = patch.rootPath.trim()
        else delete target.rootPath
      }
      if (patch.color !== undefined) {
        if (patch.color.trim()) target.color = patch.color.trim()
        else delete target.color
      }
      if (patch.defaultRuntimeId !== undefined) {
        if (patch.defaultRuntimeId.trim()) target.defaultRuntimeId = patch.defaultRuntimeId.trim()
        else delete target.defaultRuntimeId
      }
      if (patch.defaultModelId !== undefined) {
        if (patch.defaultModelId.trim()) target.defaultModelId = patch.defaultModelId.trim()
        else delete target.defaultModelId
      }
      if (patch.tags !== undefined) {
        const cleanTags = Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean)))
        if (cleanTags.length > 0) target.tags = cleanTags
        else delete target.tags
      }
      if (patch.description !== undefined) {
        if (patch.description.trim()) target.description = patch.description.trim()
        else delete target.description
      }
      if (patch.ownerRouterId !== undefined) {
        if (patch.ownerRouterId.trim()) target.ownerRouterId = patch.ownerRouterId.trim()
        else delete target.ownerRouterId
      }
      if (patch.collapsed !== undefined) target.collapsed = Boolean(patch.collapsed)
      if (patch.sortOrder !== undefined && Number.isFinite(patch.sortOrder)) {
        target.sortOrder = patch.sortOrder
      }
      target.updatedAt = Date.now()
      await this.writeWorkspacesUnlocked(list)
      return target
    })
  }

  async deleteWorkspace(id: string, opts?: { deleteSessions?: boolean }): Promise<boolean> {
    return this.enqueue(async () => {
      const list = await this.readWorkspacesUnlocked()
      const next = list.filter((w) => w.id !== id)
      if (next.length === list.length) return false
      await this.writeWorkspacesUnlocked(next)

      const index = await this.readIndex()
      let indexChanged = false
      const nextIndex: AgentSessionMeta[] = []
      for (const meta of index) {
        if (meta.workspaceId !== id) {
          nextIndex.push(meta)
          continue
        }
        indexChanged = true
        if (opts?.deleteSessions) {
          await fsp.rm(this.sessionFile(meta.id), { force: true }).catch(() => undefined)
        } else {
          const detail = await this.getSession(meta.id)
          if (detail) {
            delete detail.workspaceId
            await writeAtomic(this.sessionFile(detail.id), JSON.stringify(detail, null, 2))
            nextIndex.push(this.extractMeta(detail))
          }
        }
      }
      if (indexChanged) {
        await this.writeIndex(nextIndex)
      }
      return true
    })
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const file = this.sessionFile(sessionId)
      const index = await this.readIndex()
      const next = index.filter((item) => item.id !== sessionId)
      const existed = next.length !== index.length
      await fsp.rm(file, { force: true }).catch(() => undefined)
      await this.writeIndex(next)
      return existed
    })
  }

  /**
   * 为 `sessionId` 构建面向模型的消息列表；当未摘要的活跃内容超过 `budgetChars` 的 70% 时，
   * 自动创建并持久化一个 `kind: 'summary'` 检查点。
   * `<sessionId>.json` 中的原始消息绝不会被删除。
   */
  async prepareModelContext(sessionId: string, budgetChars: number): Promise<LlmMessage[]> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return []

      const threshold = Math.max(400, Math.floor(budgetChars * 0.7))
      let lastSummary: AgentSessionMessage | null = null
      for (const m of detail.messages) {
        if (m.kind === 'summary') lastSummary = m
      }

      const rawStartIdx = lastSummary ? (lastSummary.summarizedThroughIndex ?? -1) + 1 : 0
      const activeRawEntries: Array<{ index: number; msg: AgentSessionMessage }> = []
      let activeChars = 0
      for (let i = rawStartIdx; i < detail.messages.length; i++) {
        const msg = detail.messages[i]
        if (msg.kind === 'summary' || msg.kind === 'error') continue
        activeRawEntries.push({ index: i, msg })
        activeChars += estimateMessageChars(msg)
      }

      const keepRecentCount = 4
      if (activeChars > threshold && activeRawEntries.length > keepRecentCount + 1) {
        let splitPos = activeRawEntries.length - keepRecentCount
        // 避免在 assistant 工具调用 / 工具结果序列中间截断。
        while (splitPos > 1 && activeRawEntries[splitPos].msg.role === 'tool') {
          splitPos -= 1
        }
        if (splitPos >= 1) {
          const toSummarize = activeRawEntries.slice(0, splitPos)
          const summarizedThroughIndex = toSummarize[toSummarize.length - 1].index
          const prevSummaryText = lastSummary?.content ? `${lastSummary.content}\n` : ''
          const newLines = toSummarize.map((e) => toSummaryLine(e.msg)).join('\n')
          const combined = `${prevSummaryText}${newLines}`
          // 当多轮对话累积时，保持检查点精简
          const maxSummaryChars = Math.max(600, Math.floor(budgetChars * 0.25))
          const summaryContent =
            combined.length > maxSummaryChars
              ? `${combined.slice(combined.length - maxSummaryChars)}`
              : combined

          const checkpoint: AgentSessionMessage = {
            id: `sum-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
            role: 'system',
            kind: 'summary',
            content: summaryContent,
            summarizedThroughIndex,
            createdAt: Date.now(),
          }
          detail.messages.push(checkpoint)
          detail.updatedAt = Date.now()
          await this.writeSessionUnlocked(detail)
          lastSummary = checkpoint

          const tailMessages = activeRawEntries.slice(splitPos).map((e) => e.msg)
          return toLlmMessages([checkpoint, ...tailMessages])
        }
      }

      const modelSlice: AgentSessionMessage[] = []
      if (lastSummary) modelSlice.push(lastSummary)
      for (const entry of activeRawEntries) modelSlice.push(entry.msg)
      return toLlmMessages(modelSlice)
    })
  }

  /**
   * 手动触发上下文压缩：保留最近 6 条活跃消息，将较早消息汇总写入 `kind: 'summary'` 检查点。
   */
  async compactSessionNow(
    sessionId: string
  ): Promise<{ ok: boolean; summarizedCount: number; message?: string }> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) {
        return { ok: false, summarizedCount: 0, message: '未找到当前会话' }
      }
      let lastSummary: AgentSessionMessage | null = null
      for (const m of detail.messages) {
        if (m.kind === 'summary') lastSummary = m
      }
      const rawStartIdx = lastSummary ? (lastSummary.summarizedThroughIndex ?? -1) + 1 : 0
      const activeRawEntries: Array<{ index: number; msg: AgentSessionMessage }> = []
      for (let i = rawStartIdx; i < detail.messages.length; i++) {
        const msg = detail.messages[i]
        if (msg.kind === 'summary' || msg.kind === 'error') continue
        activeRawEntries.push({ index: i, msg })
      }
      const keepRecentCount = 6
      if (activeRawEntries.length <= keepRecentCount) {
        return {
          ok: false,
          summarizedCount: 0,
          message: '当前会话消息较少，无需压缩',
        }
      }
      let splitPos = activeRawEntries.length - keepRecentCount
      while (splitPos > 1 && activeRawEntries[splitPos].msg.role === 'tool') {
        splitPos -= 1
      }
      if (splitPos < 1) {
        return {
          ok: false,
          summarizedCount: 0,
          message: '当前会话消息较少，无需压缩',
        }
      }
      const toSummarize = activeRawEntries.slice(0, splitPos)
      const summarizedThroughIndex = toSummarize[toSummarize.length - 1].index
      const prevSummaryText = lastSummary?.content ? `${lastSummary.content}\n` : ''
      const newLines = toSummarize.map((e) => toSummaryLine(e.msg)).join('\n')
      const combined = `${prevSummaryText}${newLines}`
      const maxSummaryChars = 12_000
      const summaryContent =
        combined.length > maxSummaryChars
          ? combined.slice(combined.length - maxSummaryChars)
          : combined
      const checkpoint: AgentSessionMessage = {
        id: `sum-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        role: 'system',
        kind: 'summary',
        content: summaryContent,
        summarizedThroughIndex,
        createdAt: Date.now(),
      }
      detail.messages.push(checkpoint)
      detail.updatedAt = Date.now()
      await this.writeSessionUnlocked(detail)
      return {
        ok: true,
        summarizedCount: toSummarize.length,
        message: `已压缩 ${toSummarize.length} 条较早消息`,
      }
    })
  }

  // ---- 透明长期记忆（`userdata/agent/memory.json`） ----

  setOnMemoriesChanged(cb: ((entries: AgentMemoryEntry[]) => void) | null): void {
    this.onMemoriesChanged = cb
  }

  private async readMemoriesUnlocked(): Promise<AgentMemoryEntry[]> {
    try {
      const raw = await fsp.readFile(this.memoryPath, 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as AgentMemoryEntry[]) : []
    } catch {
      return []
    }
  }

  private async writeMemoriesUnlocked(entries: AgentMemoryEntry[]): Promise<AgentMemoryEntry[]> {
    const sorted = [...entries].sort((a, b) => b.updatedAt - a.updatedAt)
    await writeAtomic(this.memoryPath, JSON.stringify(sorted, null, 2))
    try {
      this.onMemoriesChanged?.(sorted)
    } catch {
      // 忽略监听器异常
    }
    return sorted
  }

  async listMemories(): Promise<AgentMemoryEntry[]> {
    const entries = await this.readMemoriesUnlocked()
    return [...entries].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async remember(
    text: string,
    tags: string[] = [],
    sourceSessionId?: string
  ): Promise<AgentMemoryEntry> {
    return this.enqueue(async () => {
      const clean = normalizeMemoryLine(text)
      if (!clean) throw new Error('记忆内容不能为空')
      const safeTags = Array.isArray(tags)
        ? tags.filter((t): t is string => typeof t === 'string')
        : []
      const cleanTags = Array.from(new Set(safeTags.map((t) => t.trim()).filter(Boolean)))
      const entries = await this.readMemoriesUnlocked()
      const key = clean.toLowerCase()
      const existing = entries.find((e) => normalizeMemoryLine(e.text).toLowerCase() === key)
      const now = Date.now()
      if (existing) {
        existing.text = clean
        existing.tags = Array.from(new Set([...existing.tags, ...cleanTags]))
        if (!existing.sourceSessionId && sourceSessionId) {
          existing.sourceSessionId = sourceSessionId
        }
        existing.updatedAt = now
        await this.writeMemoriesUnlocked(entries)
        return existing
      }
      if (entries.length >= MAX_MEMORY_LINES) {
        throw new Error(
          `MEMORY_LIMIT_REACHED: 长期记忆已达上限（最多 ${MAX_MEMORY_LINES} 行），请先编辑合并或删除旧条目`
        )
      }
      const entry: AgentMemoryEntry = {
        id: `mem-${now.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
        text: clean,
        tags: cleanTags,
        sourceSessionId,
        createdAt: now,
        updatedAt: now,
      }
      entries.push(entry)
      await this.writeMemoriesUnlocked(entries)
      return entry
    })
  }

  async recall(query: string, limit = 6): Promise<AgentMemoryEntry[]> {
    const rawEntries = await this.readMemoriesUnlocked()
    if (rawEntries.length === 0) return []
    const entries = [...rawEntries]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((entry) => ({ ...entry, text: normalizeMemoryLine(entry.text) }))
      .filter((entry) => entry.text.length > 0)
      .slice(0, MAX_MEMORY_LINES)
    if (entries.length === 0) return []
    const cap = Math.min(MAX_MEMORY_LINES, Math.max(1, Math.floor(limit || 6)))
    const q = query.trim().toLowerCase()
    if (!q) return entries.slice(0, cap)
    const tokens = q.split(/[\s,，。；;、]+/).filter((t) => t.length >= 1)
    const scored = entries.map((entry) => {
      const hay = `${entry.text} ${entry.tags.join(' ')}`.toLowerCase()
      let score = 0
      if (hay.includes(q)) score += 5
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 1
      }
      return { entry, score }
    })
    const matched = scored.filter((s) => s.score > 0)
    matched.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt)
    return matched.slice(0, cap).map((m) => m.entry)
  }

  async updateMemory(
    id: string,
    patch: { text?: string; tags?: string[] }
  ): Promise<AgentMemoryEntry | null> {
    if (!patch || typeof patch !== 'object') return null
    return this.enqueue(async () => {
      const entries = await this.readMemoriesUnlocked()
      const target = entries.find((m) => m.id === id)
      if (!target) return null
      if (patch.text !== undefined) {
        const clean = normalizeMemoryLine(patch.text)
        if (!clean) throw new Error('记忆内容不能为空')
        const key = clean.toLowerCase()
        const conflict = entries.find(
          (m) => m.id !== id && normalizeMemoryLine(m.text).toLowerCase() === key
        )
        if (conflict) {
          throw new Error('MEMORY_DUPLICATE: 已存在相同内容的记忆条目，请合并或删除重复项')
        }
        target.text = clean
      }
      if (Array.isArray(patch.tags)) {
        target.tags = Array.from(
          new Set(
            patch.tags
              .filter((t): t is string => typeof t === 'string')
              .map((t) => t.trim())
              .filter(Boolean)
          )
        )
      }
      target.updatedAt = Date.now()
      await this.writeMemoriesUnlocked(entries)
      return target
    })
  }

  async replaceMemories(
    lines: Array<{ text: string; tags?: string[] }>,
    opts?: {
      sourceSessionId?: string
      maxLines?: number
      baseSnapshot?: Record<string, number>
    }
  ): Promise<AgentMemoryEntry[]> {
    if (!Array.isArray(lines)) {
      throw new Error('lines 必须是数组')
    }
    const safeOpts = opts && typeof opts === 'object' ? opts : undefined
    return this.enqueue(async () => {
      const cap = Math.min(
        MAX_MEMORY_LINES,
        Math.max(1, Math.floor(safeOpts?.maxLines ?? MAX_MEMORY_LINES))
      )
      const currentEntries = await this.readMemoriesUnlocked()
      const existingByKey = new Map<string, AgentMemoryEntry>()
      for (const e of currentEntries) {
        const k = normalizeMemoryLine(e.text).toLowerCase()
        if (k && !existingByKey.has(k)) {
          existingByKey.set(k, e)
        }
      }

      const result: AgentMemoryEntry[] = []
      const usedKeys = new Set<string>()
      const now = Date.now()

      // 保护蒸馏期间人工或工具并发新增/编辑的条目（置顶优先保留）
      if (safeOpts?.baseSnapshot && typeof safeOpts.baseSnapshot === 'object') {
        const snap = safeOpts.baseSnapshot
        const concurrent = currentEntries
          .filter((e) => {
            const baseTs = snap[e.id]
            return baseTs === undefined || e.updatedAt > baseTs
          })
          .sort((a, b) => b.updatedAt - a.updatedAt)
        for (const e of concurrent) {
          const clean = normalizeMemoryLine(e.text)
          const key = clean.toLowerCase()
          if (!key || usedKeys.has(key)) continue
          usedKeys.add(key)
          result.push({ ...e, text: clean })
          if (result.length >= cap) {
            return this.writeMemoriesUnlocked(result)
          }
        }
      }

      for (let i = 0; i < lines.length; i += 1) {
        if (result.length >= cap) break
        const item = lines[i]
        if (!item || typeof item !== 'object') continue
        const clean = normalizeMemoryLine(typeof item.text === 'string' ? item.text : '')
        const key = clean.toLowerCase()
        if (!key || usedKeys.has(key)) continue
        usedKeys.add(key)
        const hasValidTags = Array.isArray(item.tags)
        const parsedTags = hasValidTags
          ? Array.from(
              new Set(
                item.tags!
                  .filter((t): t is string => typeof t === 'string')
                  .map((t) => t.trim())
                  .filter(Boolean)
              )
            )
          : undefined
        const existing = existingByKey.get(key)
        if (existing) {
          const nextTags = parsedTags !== undefined ? parsedTags : existing.tags
          const tagsChanged =
            nextTags.length !== existing.tags.length ||
            nextTags.some((t, idx) => t !== existing.tags[idx])
          const textChanged = clean !== existing.text
          result.push({
            ...existing,
            text: clean,
            tags: nextTags,
            updatedAt: textChanged || tagsChanged ? now : existing.updatedAt,
          })
        } else {
          result.push({
            id: `mem-${now.toString(36)}-${i.toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
            text: clean,
            tags: parsedTags ?? [],
            sourceSessionId: safeOpts?.sourceSessionId,
            createdAt: now,
            updatedAt: now,
          })
        }
      }

      return this.writeMemoriesUnlocked(result)
    })
  }

  async forget(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const entries = await this.readMemoriesUnlocked()
      const next = entries.filter((m) => m.id !== id)
      if (next.length === entries.length) return false
      await this.writeMemoriesUnlocked(next)
      return true
    })
  }

  async updateSessionMemoryMeta(
    sessionId: string,
    patch: {
      injectedMemorySnapshot?: AgentSessionMemorySnapshot
      lastDistilledMessageId?: string
      lastDistilledAt?: number
    }
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const detail = await this.getSession(sessionId)
      if (!detail) return false
      if (patch.injectedMemorySnapshot !== undefined) {
        detail.injectedMemorySnapshot = patch.injectedMemorySnapshot
      }
      if (patch.lastDistilledMessageId !== undefined) {
        detail.lastDistilledMessageId = patch.lastDistilledMessageId
      }
      if (patch.lastDistilledAt !== undefined) {
        detail.lastDistilledAt = patch.lastDistilledAt
      }
      // 直接写会话文件，不改变 updatedAt 与 index.json 排序
      await writeAtomic(this.sessionFile(detail.id), JSON.stringify(detail, null, 2))
      return true
    })
  }
}
