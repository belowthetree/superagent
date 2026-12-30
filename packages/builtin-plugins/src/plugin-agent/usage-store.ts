import fsp from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '@superagent/host-kernel'
import type {
  ProviderQuotaConfig,
  ProviderUsageSummary,
  SessionUsageSummary,
  UsageOverviewSnapshot,
} from '@superagent/shared'

interface PersistedProviderUsage {
  providerKey: string
  providerKind: 'llm' | 'acp'
  providerId: string
  providerLabel?: string
  turnCount: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  totalTokens: number
  costUsd: number
  models: string[]
  dailyTokensByDate: Record<string, number>
  monthlyTokensByMonth: Record<string, number>
  updatedAt: number
}

interface UsageStoreFile {
  version: 1
  sessions: Record<string, SessionUsageSummary>
  providers: Record<string, PersistedProviderUsage>
}

export interface RecordTurnUsageInput {
  sessionId: string
  sessionTitle?: string
  runtimeId: string
  providerKind: 'llm' | 'acp'
  providerId: string
  providerLabel?: string
  model?: string
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  totalTokens?: number
  contextUsedTokens?: number
  contextMaxTokens?: number
  costUsd?: number
  isIncrementalUpdate?: boolean
}

function dateKey(ts: number): string {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function monthKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function emptyFile(): UsageStoreFile {
  return { version: 1, sessions: {}, providers: {} }
}

function toFiniteNonNeg(val: number | undefined): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0
}

/**
 * 持久化各会话与各模型提供方（内置 LLM / 外部 ACP）的 Token、上下文占用与费用统计。
 * 落盘于 `<userdataDir>/agent/usage.json`。
 */
export class AgentUsageStore {
  readonly usagePath: string
  private writeTail: Promise<unknown> = Promise.resolve()
  private cachedData: UsageStoreFile | null = null
  private incrementalFlushTimer: NodeJS.Timeout | null = null
  private dirty = false

  constructor(agentDirOrUserdataDir: string, isAgentDir = false) {
    this.usagePath = isAgentDir
      ? path.join(agentDirOrUserdataDir, 'usage.json')
      : path.join(agentDirOrUserdataDir, 'agent', 'usage.json')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeTail.then(fn, fn)
    this.writeTail = task.then(() => undefined, () => undefined)
    return task
  }

  private async ensureLoadedUnlocked(): Promise<UsageStoreFile> {
    if (this.cachedData) return this.cachedData
    try {
      const raw = await fsp.readFile(this.usagePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<UsageStoreFile>
      this.cachedData = {
        version: 1,
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
        providers: parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : {},
      }
    } catch {
      this.cachedData = emptyFile()
    }
    return this.cachedData
  }

  private async writeUnlocked(data: UsageStoreFile): Promise<void> {
    this.cachedData = data
    this.dirty = false
    if (this.incrementalFlushTimer) {
      clearTimeout(this.incrementalFlushTimer)
      this.incrementalFlushTimer = null
    }
    await writeAtomic(this.usagePath, JSON.stringify(data))
  }

  private scheduleIncrementalFlush(): void {
    this.dirty = true
    if (this.incrementalFlushTimer) return
    this.incrementalFlushTimer = setTimeout(() => {
      this.incrementalFlushTimer = null
      void this.flush().catch(() => undefined)
    }, 300)
    this.incrementalFlushTimer.unref?.()
  }

  async flush(): Promise<void> {
    await this.enqueue(async () => {
      if (this.incrementalFlushTimer) {
        clearTimeout(this.incrementalFlushTimer)
        this.incrementalFlushTimer = null
      }
      if (!this.dirty || !this.cachedData) return
      this.dirty = false
      await writeAtomic(this.usagePath, JSON.stringify(this.cachedData))
    })
  }

  async deleteSessions(sessionIds: Iterable<string>): Promise<void> {
    await this.enqueue(async () => {
      const data = await this.ensureLoadedUnlocked()
      let removed = false
      for (const id of sessionIds) {
        if (id && Object.prototype.hasOwnProperty.call(data.sessions, id)) {
          delete data.sessions[id]
          removed = true
        }
      }
      if (removed) {
        await this.writeUnlocked(data)
      }
    })
  }

  async recordTurnUsage(entry: RecordTurnUsageInput): Promise<SessionUsageSummary> {
    return this.enqueue(async () => {
      const data = await this.ensureLoadedUnlocked()
      const now = Date.now()
      const inputTokens = toFiniteNonNeg(entry.inputTokens)
      const outputTokens = toFiniteNonNeg(entry.outputTokens)
      const cachedInputTokens = toFiniteNonNeg(entry.cachedInputTokens)
      const totalTokens =
        toFiniteNonNeg(entry.totalTokens) || inputTokens + outputTokens
      const costUsd = toFiniteNonNeg(entry.costUsd)
      const providerKey = `${entry.providerKind}:${entry.providerId}`

      const prevSes = data.sessions[entry.sessionId]
      const nextSes: SessionUsageSummary = {
        sessionId: entry.sessionId,
        sessionTitle: entry.sessionTitle ?? prevSes?.sessionTitle,
        runtimeId: entry.runtimeId,
        providerKind: entry.providerKind,
        providerId: entry.providerId,
        providerLabel: entry.providerLabel ?? prevSes?.providerLabel,
        model: entry.model ?? prevSes?.model,
        turnCount: (prevSes?.turnCount ?? 0) + (entry.isIncrementalUpdate ? 0 : 1),
        inputTokens: (prevSes?.inputTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : inputTokens),
        outputTokens: (prevSes?.outputTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : outputTokens),
        cachedInputTokens:
          (prevSes?.cachedInputTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : cachedInputTokens),
        totalTokens: (prevSes?.totalTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : totalTokens),
        contextUsedTokens:
          entry.contextUsedTokens !== undefined && Number.isFinite(entry.contextUsedTokens)
            ? Math.max(0, entry.contextUsedTokens)
            : prevSes?.contextUsedTokens,
        contextMaxTokens:
          entry.contextMaxTokens !== undefined && Number.isFinite(entry.contextMaxTokens) && entry.contextMaxTokens > 0
            ? entry.contextMaxTokens
            : prevSes?.contextMaxTokens,
        costUsd: entry.isIncrementalUpdate
          ? entry.costUsd !== undefined && Number.isFinite(entry.costUsd)
            ? Math.max(prevSes?.costUsd ?? 0, entry.costUsd)
            : (prevSes?.costUsd ?? 0)
          : (prevSes?.costUsd ?? 0) + costUsd,
        updatedAt: now,
      }
      data.sessions[entry.sessionId] = nextSes

      const prevProv = data.providers[providerKey]
      const models = new Set<string>(prevProv?.models ?? [])
      if (entry.model && entry.model.trim()) models.add(entry.model.trim())
      const daily = { ...(prevProv?.dailyTokensByDate ?? {}) }
      const monthly = { ...(prevProv?.monthlyTokensByMonth ?? {}) }
      const day = dateKey(now)
      const month = monthKey(now)

      if (!entry.isIncrementalUpdate && totalTokens > 0) {
        daily[day] = (daily[day] ?? 0) + totalTokens
        monthly[month] = (monthly[month] ?? 0) + totalTokens
      }

      // 仅保留最近 90 天与 24 个月桶，防止 JSON 无限膨胀
      const dayKeys = Object.keys(daily).sort()
      while (dayKeys.length > 90) {
        const drop = dayKeys.shift()
        if (drop) delete daily[drop]
      }
      const monthKeys = Object.keys(monthly).sort()
      while (monthKeys.length > 24) {
        const drop = monthKeys.shift()
        if (drop) delete monthly[drop]
      }

      data.providers[providerKey] = {
        providerKey,
        providerKind: entry.providerKind,
        providerId: entry.providerId,
        providerLabel: entry.providerLabel ?? prevProv?.providerLabel,
        turnCount: (prevProv?.turnCount ?? 0) + (entry.isIncrementalUpdate ? 0 : 1),
        inputTokens: (prevProv?.inputTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : inputTokens),
        outputTokens: (prevProv?.outputTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : outputTokens),
        cachedInputTokens:
          (prevProv?.cachedInputTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : cachedInputTokens),
        totalTokens: (prevProv?.totalTokens ?? 0) + (entry.isIncrementalUpdate ? 0 : totalTokens),
        costUsd: entry.isIncrementalUpdate
          ? (prevProv?.costUsd ?? 0)
          : (prevProv?.costUsd ?? 0) + costUsd,
        models: Array.from(models).slice(-12),
        dailyTokensByDate: daily,
        monthlyTokensByMonth: monthly,
        updatedAt: now,
      }

      if (entry.isIncrementalUpdate) {
        this.scheduleIncrementalFlush()
      } else {
        await this.writeUnlocked(data)
      }
      return { ...nextSes }
    })
  }

  async getSessionUsage(sessionId: string): Promise<SessionUsageSummary | null> {
    const data = await this.enqueue(() => this.ensureLoadedUnlocked())
    const found = data.sessions[sessionId]
    return found ? { ...found } : null
  }

  async getOverview(opts?: {
    quotas?: Record<string, ProviderQuotaConfig>
    sessionTitles?: Map<string, string>
  }): Promise<UsageOverviewSnapshot> {
    const data = await this.enqueue(() => this.ensureLoadedUnlocked())
    const now = Date.now()
    const today = dateKey(now)
    const thisMonth = monthKey(now)
    const quotas = opts?.quotas ?? {}

    const sessions = Object.values(data.sessions)
      .map((s) => ({
        ...s,
        sessionTitle: opts?.sessionTitles?.get(s.sessionId) ?? s.sessionTitle,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)

    const providers: ProviderUsageSummary[] = Object.values(data.providers)
      .map((p) => ({
        providerKey: p.providerKey,
        providerKind: p.providerKind,
        providerId: p.providerId,
        providerLabel: p.providerLabel,
        turnCount: p.turnCount,
        inputTokens: p.inputTokens,
        outputTokens: p.outputTokens,
        cachedInputTokens: p.cachedInputTokens,
        totalTokens: p.totalTokens,
        todayTokens: p.dailyTokensByDate?.[today] ?? 0,
        monthTokens: p.monthlyTokensByMonth?.[thisMonth] ?? 0,
        costUsd: p.costUsd,
        models: p.models ?? [],
        quota: quotas[p.providerKey] ?? quotas[p.providerId],
        updatedAt: p.updatedAt,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.updatedAt - a.updatedAt)

    const totals = {
      sessionCount: sessions.length,
      turnCount: sessions.reduce((acc, s) => acc + s.turnCount, 0),
      inputTokens: sessions.reduce((acc, s) => acc + s.inputTokens, 0),
      outputTokens: sessions.reduce((acc, s) => acc + s.outputTokens, 0),
      cachedInputTokens: sessions.reduce((acc, s) => acc + s.cachedInputTokens, 0),
      totalTokens: sessions.reduce((acc, s) => acc + s.totalTokens, 0),
      costUsd: sessions.reduce((acc, s) => acc + s.costUsd, 0),
    }

    return {
      totals,
      providers,
      sessions,
      updatedAt: now,
    }
  }

  async reset(
    scope?: 'all' | { sessionId: string } | { providerKey: string },
    opts?: { quotas?: Record<string, ProviderQuotaConfig>; sessionTitles?: Map<string, string> }
  ): Promise<UsageOverviewSnapshot> {
    await this.enqueue(async () => {
      const data = await this.ensureLoadedUnlocked()
      if (!scope || scope === 'all') {
        await this.writeUnlocked(emptyFile())
        return
      }
      if ('sessionId' in scope) {
        delete data.sessions[scope.sessionId]
      } else if ('providerKey' in scope) {
        delete data.providers[scope.providerKey]
      }
      await this.writeUnlocked(data)
    })
    return this.getOverview(opts)
  }
}
