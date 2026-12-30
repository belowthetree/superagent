import type { TimelineCursor, TimelineFetchResult } from '@superagent/remote-protocol'
import type {
  AgentActiveRunSnapshot,
  AgentApprovalRequest,
  AgentEvent,
  AgentMessageBlock,
  AgentQuestionRequest,
  AgentQueuedPromptItem,
  AgentSessionMessage,
  AgentSessionMeta,
  SessionUsageSummary,
} from '@superagent/shared'

export interface TimelineActiveRunState extends AgentActiveRunSnapshot {
  /** Set when a terminal run event arrived and the client is waiting for authoritative fetchTimeline persistence. */
  finishing?: boolean
}

export interface TimelineSessionState {
  sessionId: string
  sessionMeta: AgentSessionMeta | null
  messages: AgentSessionMessage[]
  hasOlder: boolean
  nextBeforeMessageId: string | null
  latestMessageId: string | null
  lastEventSeq: number
  activeRun: TimelineActiveRunState | null
  queue: AgentQueuedPromptItem[]
  pendingApprovals: AgentApprovalRequest[]
  pendingQuestions: AgentQuestionRequest[]
  usage: SessionUsageSummary | null
}

export type TimelineListener = (sessionId: string, state: TimelineSessionState) => void

function mergeMessagesPrepend(
  older: readonly AgentSessionMessage[],
  current: readonly AgentSessionMessage[]
): AgentSessionMessage[] {
  const seen = new Set<string>(current.map((m) => m.id))
  const prefix = older.filter((m) => !seen.has(m.id))
  return [...prefix, ...current]
}

function appendBlockDelta(
  blocks: AgentMessageBlock[],
  kind: 'text' | 'thought',
  delta: string,
  runId: string
): AgentMessageBlock[] {
  const last = blocks[blocks.length - 1]
  if (last && last.kind === kind) {
    const next = blocks.slice()
    next[next.length - 1] = { ...last, text: last.text + delta }
    return next
  }
  return [...blocks, { kind, id: `${runId}-${kind}-${blocks.length}`, text: delta }]
}

export class TimelineStore {
  private readonly sessions = new Map<string, TimelineSessionState>()
  private readonly listeners = new Set<TimelineListener>()

  getSession(sessionId: string): TimelineSessionState | null {
    return this.sessions.get(sessionId) ?? null
  }

  getCursor(sessionId: string): TimelineCursor | undefined {
    const st = this.sessions.get(sessionId)
    if (!st) return undefined
    return {
      lastMessageId: st.latestMessageId,
      activeRunId: st.activeRun?.runId ?? null,
      lastEventSeq: st.lastEventSeq,
    }
  }

  hydrate(sessionId: string, state: TimelineSessionState): void {
    this.sessions.set(sessionId, state)
    this.emit(sessionId, state)
  }

  applyFetchResult(
    result: TimelineFetchResult,
    opts?: { isOlderPage?: boolean }
  ): TimelineSessionState {
    const prev = this.sessions.get(result.sessionId)
    let next: TimelineSessionState

    if (result.freshness === 'current' && prev) {
      next = {
        ...prev,
        sessionMeta: result.sessionMeta ?? prev.sessionMeta,
        latestMessageId: result.latestMessageId ?? prev.latestMessageId,
        lastEventSeq: Math.max(prev.lastEventSeq, result.lastEventSeq),
        activeRun: result.activeRun,
        queue: result.queue,
        pendingApprovals: result.pendingApprovals,
        pendingQuestions: result.pendingQuestions,
        usage: result.usage,
      }
    } else if (opts?.isOlderPage && prev && Array.isArray(result.messages)) {
      next = {
        ...prev,
        sessionMeta: result.sessionMeta ?? prev.sessionMeta,
        messages: mergeMessagesPrepend(result.messages, prev.messages),
        hasOlder: Boolean(result.hasOlder),
        nextBeforeMessageId: result.nextBeforeMessageId ?? null,
        lastEventSeq: Math.max(prev.lastEventSeq, result.lastEventSeq),
        activeRun: result.activeRun,
        queue: result.queue,
        pendingApprovals: result.pendingApprovals,
        pendingQuestions: result.pendingQuestions,
        usage: result.usage,
      }
    } else {
      const isStaleFetch = Boolean(
        !opts?.isOlderPage &&
          prev &&
          prev.lastEventSeq > 0 &&
          result.lastEventSeq > 0 &&
          result.lastEventSeq < prev.lastEventSeq
      )
      let messages = result.messages ? [...result.messages] : []
      let latestMessageId = result.latestMessageId
      let hasOlder = Boolean(result.hasOlder)
      let nextBeforeMessageId = result.nextBeforeMessageId ?? null
      if (isStaleFetch && prev && result.messages) {
        const fetched = result.messages
        const fetchedIds = new Set(fetched.map((m) => m.id))
        const firstSharedIdx = prev.messages.findIndex((m) => fetchedIds.has(m.id))
        let lastSharedIdx = -1
        for (let i = prev.messages.length - 1; i >= 0; i -= 1) {
          if (fetchedIds.has(prev.messages[i].id)) {
            lastSharedIdx = i
            break
          }
        }
        let olderPrefix: AgentSessionMessage[] = []
        let missingNewer: AgentSessionMessage[] = []
        if (lastSharedIdx >= 0) {
          if (firstSharedIdx > 0) {
            olderPrefix = prev.messages
              .slice(0, firstSharedIdx)
              .filter((m) => !fetchedIds.has(m.id))
          }
          missingNewer = prev.messages
            .slice(lastSharedIdx + 1)
            .filter((m) => !fetchedIds.has(m.id))
        } else if (fetched.length === 0) {
          missingNewer = [...prev.messages]
        } else {
          const firstTs = fetched[0].createdAt
          const lastTs = fetched[fetched.length - 1].createdAt
          olderPrefix = prev.messages.filter((m) => m.createdAt < firstTs)
          missingNewer = prev.messages.filter((m) => m.createdAt >= lastTs)
        }
        if (olderPrefix.length > 0) {
          hasOlder = prev.hasOlder
          nextBeforeMessageId = prev.nextBeforeMessageId
        }
        if (olderPrefix.length > 0 || missingNewer.length > 0) {
          messages = [...olderPrefix, ...messages, ...missingNewer]
        }
        if (missingNewer.length > 0) {
          latestMessageId = missingNewer[missingNewer.length - 1].id
        }
      }
      const activeRun =
        isStaleFetch &&
        prev &&
        result.activeRun === null &&
        prev.activeRun &&
        !prev.activeRun.finishing
          ? prev.activeRun
          : result.activeRun
      next = {
        sessionId: result.sessionId,
        sessionMeta: result.sessionMeta,
        messages,
        hasOlder,
        nextBeforeMessageId,
        latestMessageId,
        lastEventSeq: isStaleFetch && prev
          ? Math.max(prev.lastEventSeq, result.lastEventSeq)
          : result.lastEventSeq,
        activeRun,
        queue: result.queue,
        pendingApprovals: result.pendingApprovals,
        pendingQuestions: result.pendingQuestions,
        usage: result.usage,
      }
    }

    this.sessions.set(result.sessionId, next)
    this.emit(result.sessionId, next)
    return next
  }

  applyAgentEvent(ev: AgentEvent, seq?: number): TimelineSessionState {
    const prev: TimelineSessionState = this.sessions.get(ev.sessionId) ?? {
      sessionId: ev.sessionId,
      sessionMeta: null,
      messages: [],
      hasOlder: false,
      nextBeforeMessageId: null,
      latestMessageId: null,
      lastEventSeq: 0,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
    }

    const nextSeq = seq !== undefined ? Math.max(prev.lastEventSeq, seq) : prev.lastEventSeq
    let next: TimelineSessionState = { ...prev, lastEventSeq: nextSeq }

    switch (ev.type) {
      case 'run-start':
        if (ev.userMessage && !next.messages.some((m) => m.id === ev.userMessage!.id)) {
          next.messages = [...next.messages, ev.userMessage]
          next.latestMessageId = ev.userMessage.id
        }
        next.activeRun = {
          runId: ev.runId,
          sessionId: ev.sessionId,
          runtimeId: ev.runtimeId,
          startedAt: ev.ts,
          status: 'running',
          blocks: [],
        }
        break
      case 'text-delta':
        if (next.activeRun && next.activeRun.runId === ev.runId) {
          next.activeRun = {
            ...next.activeRun,
            blocks: appendBlockDelta(next.activeRun.blocks, 'text', ev.delta, ev.runId),
          }
        } else {
          next.activeRun = {
            runId: ev.runId,
            sessionId: ev.sessionId,
            runtimeId: 'builtin',
            startedAt: ev.ts,
            status: 'running',
            blocks: [{ kind: 'text', id: `${ev.runId}-text-0`, text: ev.delta }],
          }
        }
        break
      case 'reasoning-delta':
        if (next.activeRun && next.activeRun.runId === ev.runId) {
          next.activeRun = {
            ...next.activeRun,
            blocks: appendBlockDelta(next.activeRun.blocks, 'thought', ev.delta, ev.runId),
          }
        } else {
          next.activeRun = {
            runId: ev.runId,
            sessionId: ev.sessionId,
            runtimeId: 'builtin',
            startedAt: ev.ts,
            status: 'running',
            blocks: [{ kind: 'thought', id: `${ev.runId}-thought-0`, text: ev.delta }],
          }
        }
        break
      case 'tool-call':
        if (next.activeRun && next.activeRun.runId === ev.runId) {
          const idx = next.activeRun.blocks.findIndex(
            (b) => b.kind === 'tool-call' && b.toolCall.id === ev.toolCall.id
          )
          const blocks = next.activeRun.blocks.slice()
          if (idx >= 0) {
            blocks[idx] = { kind: 'tool-call', toolCall: ev.toolCall }
          } else {
            blocks.push({ kind: 'tool-call', toolCall: ev.toolCall })
          }
          next.activeRun = { ...next.activeRun, blocks }
        }
        break
      case 'tool-result':
        if (next.activeRun && next.activeRun.runId === ev.runId) {
          const blocks = next.activeRun.blocks.map((b) =>
            b.kind === 'tool-call' && b.toolCall.id === ev.toolCallId
              ? {
                  kind: 'tool-call' as const,
                  toolCall: {
                    ...b.toolCall,
                    status: ev.ok ? ('ok' as const) : ('error' as const),
                    result: ev.result,
                    error: ev.error,
                    detail: ev.detail ?? b.toolCall.detail,
                    truncated: ev.truncated ?? b.toolCall.truncated,
                    durationMs: ev.durationMs,
                  },
                }
              : b
          )
          next.activeRun = { ...next.activeRun, blocks }
        }
        break
      case 'approval-required':
        next.pendingApprovals = [
          ...next.pendingApprovals.filter((a) => a.approvalId !== ev.approval.approvalId),
          ev.approval,
        ]
        if (next.activeRun && next.activeRun.runId === ev.runId) {
          next.activeRun = { ...next.activeRun, status: 'waiting-approval' }
        }
        break
      case 'approval-resolved':
        next.pendingApprovals = next.pendingApprovals.filter(
          (a) => a.approvalId !== ev.approvalId
        )
        if (
          next.activeRun &&
          next.activeRun.runId === ev.runId &&
          next.pendingApprovals.length === 0
        ) {
          next.activeRun = { ...next.activeRun, status: 'running' }
        }
        break
      case 'question-required':
        next.pendingQuestions = [
          ...next.pendingQuestions.filter((q) => q.questionId !== ev.question.questionId),
          ev.question,
        ]
        break
      case 'question-resolved':
        next.pendingQuestions = next.pendingQuestions.filter(
          (q) => q.questionId !== ev.questionId
        )
        break
      case 'run-done':
      case 'run-error':
      case 'run-cancelled':
        if (next.activeRun && next.activeRun.runId === ev.runId) {
          const terminalStatus =
            ev.type === 'run-done'
              ? 'completed'
              : ev.type === 'run-error'
                ? 'error'
                : 'cancelled'
          next.activeRun = {
            ...next.activeRun,
            status: terminalStatus,
            finishing: true,
          }
        }
        break
      default:
        break
    }

    this.sessions.set(ev.sessionId, next)
    this.emit(ev.sessionId, next)
    return next
  }

  clear(): void {
    this.sessions.clear()
  }

  subscribe(listener: TimelineListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(sessionId: string, state: TimelineSessionState): void {
    for (const fn of this.listeners) {
      try {
        fn(sessionId, state)
      } catch {
        // isolate listener error
      }
    }
  }
}
