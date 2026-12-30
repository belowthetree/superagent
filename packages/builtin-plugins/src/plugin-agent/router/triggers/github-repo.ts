import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  GithubRepoTriggerConfigSchema,
  matchesAnyBranch,
  validateWithSchema,
  type TriggerDetailBlock,
  type TriggerInstanceConfig,
  type TriggerProbeResult,
  type TriggerProgressItem,
  type TriggerProgressSnapshot,
  type TriggerProgressStep,
} from '@superagent/shared'
import type {
  TriggerEmitFn,
  TriggerProviderRuntime,
  TriggerRuntimeHelpers,
} from '@superagent/host-kernel'

const execFileAsync = promisify(execFile)

export type GithubFetchFn = typeof globalThis.fetch

export type GithubTokenProvider = (opts: {
  authMode: 'gh-cli' | 'token-env' | 'anonymous'
  tokenEnvVar: string
  forceRefresh?: boolean
}) => Promise<string | undefined>

interface GithubTriggerState {
  initialized?: boolean
  eventsEtag?: string
  seenEventIds?: string[]
  runsEtag?: string
  seenFailedRunIds?: string[]
  /** 首次基线/迁移时仓库已结束的运行 ID（永不纳入触发历史） */
  baselineCompletedRunIds?: string[]
  /** 首次基线/迁移时仓库已结束运行的最大数字 ID（抗时钟偏差） */
  baselineCutoffRunId?: number
  /** 触发器建立后观测到的 CI 运行记录（重启与 304 时保留） */
  trackedRuns?: GithubWorkflowRunItem[]
  /** 兼容旧字段读取 */
  seenRunIds?: string[]
  rateLimitResetAt?: number
}

interface GithubWorkflowRunItem {
  id: number | string
  name?: string
  display_title?: string
  head_branch?: string
  head_sha?: string
  status?: string
  conclusion?: string | null
  html_url?: string
  created_at?: string
  updated_at?: string
  run_started_at?: string
  actor?: { login?: string; type?: string }
}

interface GithubJobStepItem {
  name?: string
  number?: number
  status?: string
  conclusion?: string | null
  started_at?: string
  completed_at?: string
}

interface GithubJobItem {
  id: number | string
  name?: string
  status?: string
  conclusion?: string | null
  started_at?: string
  completed_at?: string
  steps?: GithubJobStepItem[]
}

const GITHUB_REPO_CONFIG_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['owner', 'repo'],
  properties: {
    owner: { type: 'string', description: 'GitHub 组织或用户名' },
    repo: { type: 'string', description: 'GitHub 仓库名' },
    authMode: { type: 'string', enum: ['gh-cli', 'token-env', 'anonymous'], description: '鉴权模式（默认 gh-cli）' },
    tokenEnvVar: { type: 'string', description: 'token-env 模式下读取的环境变量名（默认 GITHUB_TOKEN）' },
    pollIntervalMs: { type: 'number', description: '轮询间隔毫秒（anonymous 强制 >= 300000）' },
    branches: { type: 'array', items: { type: 'string' }, description: '仅关注的分支名（可选）' },
    labels: { type: 'array', items: { type: 'string' }, description: '仅关注的标签（可选）' },
    ignoreBots: { type: 'boolean', description: '忽略 bot 触发的事件（默认 true）' },
    apiBaseUrl: { type: 'string', description: 'GitHub API 基地址（默认 https://api.github.com）' },
  },
}

function isBotActor(actor?: { login?: string; type?: string }): boolean {
  if (!actor) return false
  if (actor.type === 'Bot') return true
  if (actor.login && /\[bot\]$/i.test(actor.login)) return true
  return false
}

export function createDefaultGithubTokenProvider(): GithubTokenProvider {
  let cachedGhToken: string | undefined
  return async ({ authMode, tokenEnvVar, forceRefresh }) => {
    if (authMode === 'anonymous') return undefined
    if (authMode === 'token-env') {
      const val = process.env[tokenEnvVar]
      return val?.trim() || undefined
    }
    if (!forceRefresh && cachedGhToken) return cachedGhToken
    cachedGhToken = undefined
    const res = await execFileAsync('gh', ['auth', 'token'], {
      windowsHide: true,
      timeout: 5000,
    })
    const token = String(res.stdout ?? '').trim()
    if (!token) throw new Error('gh auth token 返回空值，请先运行 gh auth login')
    cachedGhToken = token
    return token
  }
}

interface GithubEventItem {
  id: string
  type: string
  actor?: { login?: string; type?: string }
  created_at?: string
  payload?: Record<string, unknown>
}

function mapGithubRunStatus(
  status?: string,
  conclusion?: string | null
): TriggerProgressItem['status'] {
  if (status === 'queued' || status === 'waiting' || status === 'pending') return 'queued'
  if (status === 'in_progress' || status === 'requested') return 'running'
  if (conclusion === 'success') return 'success'
  if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'startup_failure') {
    return 'failed'
  }
  if (conclusion === 'cancelled' || conclusion === 'skipped') return 'cancelled'
  if (conclusion === 'neutral' || conclusion === 'action_required') return 'warning'
  return status === 'completed' ? 'success' : 'idle'
}

function computeIsoDurationMs(start?: string, end?: string): number | undefined {
  if (!start) return undefined
  const s = Date.parse(start)
  const e = end ? Date.parse(end) : Date.now()
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return undefined
  return e - s
}

function mapGithubEvent(item: GithubEventItem): {
  eventName: string
  summary: string
  branch?: string
  labels?: string[]
  entityId: string
  updatedAt: string
} | null {
  const payload = item.payload ?? {}
  const updatedAt = item.created_at ?? ''
  switch (item.type) {
    case 'PushEvent': {
      const ref = String(payload.ref ?? '')
      const branch = ref.replace(/^refs\/heads\//, '')
      const head = String(payload.head ?? '').slice(0, 8)
      return {
        eventName: 'push',
        summary: `Push 到分支 ${branch || ref} (${head || item.id})`,
        branch,
        entityId: String(payload.head ?? item.id),
        updatedAt,
      }
    }
    case 'PullRequestEvent': {
      const action = String(payload.action ?? '')
      const pr = (payload.pull_request as Record<string, unknown> | undefined) ?? {}
      const prNum = String(payload.number ?? pr.number ?? item.id)
      const title = String(pr.title ?? '')
      const base = (pr.base as Record<string, unknown> | undefined) ?? {}
      const branch = typeof base.ref === 'string' ? base.ref : undefined
      const labels = Array.isArray(pr.labels)
        ? pr.labels.map((l) => String((l as { name?: string })?.name ?? '')).filter(Boolean)
        : undefined
      if (action === 'opened' || action === 'reopened') {
        return {
          eventName: 'pr-opened',
          summary: `PR #${prNum} 已打开：${title}`,
          branch,
          labels,
          entityId: prNum,
          updatedAt,
        }
      }
      return {
        eventName: 'pr-updated',
        summary: `PR #${prNum} 更新 (${action})：${title}`,
        branch,
        labels,
        entityId: prNum,
        updatedAt,
      }
    }
    case 'IssuesEvent': {
      const action = String(payload.action ?? '')
      if (action !== 'opened' && action !== 'reopened') return null
      const issue = (payload.issue as Record<string, unknown> | undefined) ?? {}
      const num = String(issue.number ?? item.id)
      const title = String(issue.title ?? '')
      const labels = Array.isArray(issue.labels)
        ? issue.labels.map((l) => String((l as { name?: string })?.name ?? '')).filter(Boolean)
        : undefined
      return {
        eventName: 'issue-opened',
        summary: `Issue #${num} 已打开：${title}`,
        labels,
        entityId: num,
        updatedAt,
      }
    }
    case 'IssueCommentEvent': {
      const issue = (payload.issue as Record<string, unknown> | undefined) ?? {}
      const comment = (payload.comment as Record<string, unknown> | undefined) ?? {}
      const num = String(issue.number ?? item.id)
      const bodyPreview = String(comment.body ?? '').replace(/\s+/g, ' ').slice(0, 80)
      return {
        eventName: 'issue-comment',
        summary: `Issue/PR #${num} 新评论：${bodyPreview}`,
        entityId: String(comment.id ?? item.id),
        updatedAt,
      }
    }
    case 'ReleaseEvent': {
      const action = String(payload.action ?? '')
      if (action !== 'published') return null
      const rel = (payload.release as Record<string, unknown> | undefined) ?? {}
      const tag = String(rel.tag_name ?? item.id)
      return {
        eventName: 'release-published',
        summary: `新 Release 发布：${tag}`,
        entityId: tag,
        updatedAt,
      }
    }
    default:
      return null
  }
}

export function createGithubRepoTriggerProvider(opts?: {
  fetchFn?: GithubFetchFn
  tokenProvider?: GithubTokenProvider
}): TriggerProviderRuntime {
  const fetchFn = opts?.fetchFn ?? globalThis.fetch
  const tokenProvider = opts?.tokenProvider ?? createDefaultGithubTokenProvider()
  const activeEntries = new Map<
    string,
    {
      timer?: NodeJS.Timeout
      nextPollAt?: number
      scheduledDelayMs?: number
      stopped: boolean
      polling: boolean
      hasRunningRun: boolean
      hasFetchedRuns: boolean
      instance: TriggerInstanceConfig
      emit: TriggerEmitFn
      helpers: TriggerRuntimeHelpers
      lastRuns: GithubWorkflowRunItem[]
      lastEventStats: { push: number; pr: number; issue: number }
    }
  >()
  const JOBS_CACHE_TTL_MS = 10_000
  const JOBS_CACHE_MAX = 100
  const jobsCache = new Map<
    string,
    { expiresAt: number; blocks: TriggerDetailBlock[] }
  >()

  function setJobsCache(key: string, blocks: TriggerDetailBlock[]): void {
    if (jobsCache.has(key)) jobsCache.delete(key)
    jobsCache.set(key, { expiresAt: Date.now() + JOBS_CACHE_TTL_MS, blocks })
    while (jobsCache.size > JOBS_CACHE_MAX) {
      const oldest = jobsCache.keys().next().value
      if (oldest === undefined) break
      jobsCache.delete(oldest)
    }
  }

  function clearJobsCacheForTrigger(triggerId: string): void {
    const prefix = `${triggerId}:`
    for (const k of Array.from(jobsCache.keys())) {
      if (k.startsWith(prefix)) jobsCache.delete(k)
    }
  }

  function computeNextPollMs(
    cfg: { authMode: 'gh-cli' | 'token-env' | 'anonymous'; pollIntervalMs?: number },
    isViewerActive: boolean,
    hasRunningRun: boolean
  ): number {
    if (cfg.authMode === 'anonymous') {
      return Math.max(300_000, cfg.pollIntervalMs ?? 300_000)
    }
    const base = Math.max(15_000, cfg.pollIntervalMs ?? 60_000)
    if (isViewerActive && hasRunningRun) {
      return Math.min(base, 20_000)
    }
    return base
  }

  function sortAndCapTrackedRuns(
    runs: Iterable<GithubWorkflowRunItem>,
    maxTotal = 30
  ): GithubWorkflowRunItem[] {
    const arr = Array.from(runs)
    arr.sort((a, b) => {
      const sa = mapGithubRunStatus(a.status, a.conclusion)
      const sb = mapGithubRunStatus(b.status, b.conclusion)
      const aa = sa === 'running' || sa === 'queued' ? 0 : 1
      const ab = sb === 'running' || sb === 'queued' ? 0 : 1
      if (aa !== ab) return aa - ab
      const ta = Date.parse(a.updated_at ?? a.created_at ?? '') || 0
      const tb = Date.parse(b.updated_at ?? b.created_at ?? '') || 0
      if (ta !== tb) return tb - ta
      const na = Number(a.id)
      const nb = Number(b.id)
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na
      return String(b.id).localeCompare(String(a.id))
    })
    const active: GithubWorkflowRunItem[] = []
    const finished: GithubWorkflowRunItem[] = []
    for (const r of arr) {
      const st = mapGithubRunStatus(r.status, r.conclusion)
      if (st === 'running' || st === 'queued') active.push(r)
      else finished.push(r)
    }
    const remaining = Math.max(0, maxTotal - active.length)
    return [...active, ...finished.slice(0, remaining)]
  }

  function buildProgressSnapshot(
    instance: TriggerInstanceConfig,
    cfg: { owner: string; repo: string; authMode: 'gh-cli' | 'token-env' | 'anonymous'; pollIntervalMs?: number },
    runs: GithubWorkflowRunItem[],
    eventStats: { push: number; pr: number; issue: number },
    nextPollAt?: number
  ): TriggerProgressSnapshot {
    // 保留触发器建立后观测到的全部活跃与已结束 CI，由查看器默认仅展示活跃项并折叠已结束项
    const orderedRuns = sortAndCapTrackedRuns(runs, 20)
    const items: TriggerProgressItem[] = orderedRuns.map((run) => {
      const idStr = String(run.id)
      const status = mapGithubRunStatus(run.status, run.conclusion)
      const isActive = status === 'running' || status === 'queued'
      const durationMs = computeIsoDurationMs(
        run.run_started_at ?? run.created_at,
        run.status === 'completed' ? run.updated_at : undefined
      )
      const shortSha = run.head_sha ? run.head_sha.slice(0, 7) : ''
      const actions: NonNullable<TriggerProgressItem['actions']> = []
      if (run.html_url && /^https?:\/\//i.test(run.html_url)) {
        actions.push({
          id: 'open-run',
          label: '在 GitHub 打开',
          kind: 'open-url',
          url: run.html_url,
        })
      }
      if (status === 'failed') {
        actions.push({
          id: 'analyze-failure',
          label: '让路由分析失败原因',
          kind: 'dispatch-router',
          prompt: `请分析 GitHub Actions 失败运行：${cfg.owner}/${cfg.repo} · ${run.name ?? run.display_title ?? idStr}（分支 ${run.head_branch ?? '未知'}，SHA ${shortSha || '未知'}）${run.html_url ? `，链接：${run.html_url}` : ''}`,
        })
      }
      return {
        id: idStr,
        title: run.name || run.display_title || `Workflow #${idStr}`,
        subtitle: [run.head_branch, shortSha].filter(Boolean).join(' · ') || undefined,
        status,
        group: isActive ? 'active' : 'finished',
        metrics: durationMs !== undefined
          ? [{ label: '耗时', value: `${Math.max(1, Math.round(durationMs / 1000))}s`, tone: status === 'failed' ? 'danger' : 'neutral' }]
          : undefined,
        url: run.html_url && /^https?:\/\//i.test(run.html_url) ? run.html_url : undefined,
        actions: actions.length > 0 ? actions : undefined,
        hasLazyDetail: true,
        updatedAt: run.updated_at ? Date.parse(run.updated_at) || Date.now() : Date.now(),
      }
    })

    const runningCount = items.filter((it) => it.group === 'active').length
    const finishedItems = items.filter((it) => it.group === 'finished')
    const finishedCount = finishedItems.length
    const latestFinishedFailed = finishedItems[0]?.status === 'failed'
    const overallStatus: TriggerProgressSnapshot['overallStatus'] =
      runningCount > 0
        ? 'running'
        : latestFinishedFailed
          ? 'failed'
          : finishedCount > 0
            ? 'success'
            : 'idle'

    const headline =
      runningCount > 0 && finishedCount > 0
        ? `${cfg.owner}/${cfg.repo} · ${runningCount} 个运行中 · ${finishedCount} 个已结束`
        : runningCount > 0
          ? `${cfg.owner}/${cfg.repo} · ${runningCount} 个运行中`
          : latestFinishedFailed
            ? `${cfg.owner}/${cfg.repo} · 最近 CI 失败（${finishedCount} 个已结束）`
            : finishedCount > 0
              ? `${cfg.owner}/${cfg.repo} · 当前无运行中 CI（${finishedCount} 个已结束）`
              : `${cfg.owner}/${cfg.repo} · 当前无运行中 CI`

    const subscribed = (name: string) =>
      instance.events.includes('*') || instance.events.includes(name)
    const badges: NonNullable<TriggerProgressSnapshot['badges']> = []
    if (subscribed('push')) {
      badges.push({ label: 'Push', value: String(eventStats.push), tone: 'neutral' })
    }
    if (subscribed('pr-opened') || subscribed('pr-updated')) {
      badges.push({ label: 'PR', value: String(eventStats.pr), tone: 'accent' })
    }
    if (subscribed('issue-opened') || subscribed('issue-comment')) {
      badges.push({ label: 'Issue', value: String(eventStats.issue), tone: 'neutral' })
    }

    return {
      triggerId: instance.id,
      providerType: instance.providerType,
      overallStatus,
      headline,
      ...(badges.length > 0 ? { badges } : {}),
      items,
      updatedAt: Date.now(),
      nextPollAt,
    }
  }

  function scheduleNextPoll(triggerId: string, opts?: { onlyIfEarlier?: boolean }): void {
    const entry = activeEntries.get(triggerId)
    if (!entry || entry.stopped) return
    const cfgCheck = validateWithSchema(GithubRepoTriggerConfigSchema, entry.instance.config)
    const cfg = cfgCheck.ok
      ? cfgCheck.data
      : { authMode: 'gh-cli' as const, pollIntervalMs: 60_000 }
    const delayMs = computeNextPollMs(
      cfg,
      Boolean(entry.helpers.isViewerActive?.()),
      entry.hasRunningRun
    )
    if (opts?.onlyIfEarlier && entry.timer && entry.nextPollAt !== undefined) {
      const remaining = entry.nextPollAt - Date.now()
      if (remaining > 0 && remaining <= delayMs) {
        return
      }
    }
    if (entry.timer) clearTimeout(entry.timer)
    entry.scheduledDelayMs = delayMs
    entry.nextPollAt = Date.now() + delayMs
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      entry.nextPollAt = undefined
      entry.scheduledDelayMs = undefined
      void runPoll(entry.instance, entry.emit, entry.helpers, entry).finally(() => {
        scheduleNextPoll(triggerId)
      })
    }, delayMs)
    entry.timer.unref?.()
  }

  async function requestGithub(
    url: string,
    cfg: { authMode: 'gh-cli' | 'token-env' | 'anonymous'; tokenEnvVar: string },
    etag?: string
  ): Promise<Response> {
    const useTimeoutSignal =
      fetchFn === globalThis.fetch && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    const doFetch = async (forceRefresh: boolean) => {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      }
      if (etag) headers['If-None-Match'] = etag
      const token = await tokenProvider({
        authMode: cfg.authMode,
        tokenEnvVar: cfg.tokenEnvVar,
        forceRefresh,
      })
      if (token) headers.Authorization = `Bearer ${token}`
      return useTimeoutSignal
        ? fetchFn(url, { headers, signal: AbortSignal.timeout(15_000) })
        : fetchFn(url, { headers })
    }

    const res = await doFetch(false)
    // P2-2：gh-cli 缓存的 token 收到 401 时失效重取一次
    if (res.status === 401 && cfg.authMode === 'gh-cli') {
      return doFetch(true)
    }
    return res
  }

  function checkRateLimit(res: Response, state: GithubTriggerState): void {
    const remaining = res.headers?.get?.('x-ratelimit-remaining')
    const reset = res.headers?.get?.('x-ratelimit-reset')
    if (remaining === '0' && reset) {
      const resetSec = Number(reset)
      if (Number.isFinite(resetSec) && resetSec > 0) {
        state.rateLimitResetAt = resetSec * 1000
      }
    }
  }

  async function runPoll(
    instance: TriggerInstanceConfig,
    emit: TriggerEmitFn,
    helpers: TriggerRuntimeHelpers,
    entry: {
      stopped: boolean
      polling: boolean
      hasRunningRun: boolean
      hasFetchedRuns: boolean
      lastRuns: GithubWorkflowRunItem[]
      lastEventStats: { push: number; pr: number; issue: number }
    },
    optsPoll?: { forceRuns?: boolean }
  ): Promise<TriggerProgressSnapshot | null> {
    if (entry.stopped || entry.polling) return null
    entry.polling = true
    try {
      const cfgCheck = validateWithSchema(GithubRepoTriggerConfigSchema, instance.config)
      if (!cfgCheck.ok) throw new Error(`github.repo 配置无效: ${cfgCheck.error}`)
      const cfg = cfgCheck.data
      const apiBase = (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
      const state = ((await helpers.getState()) ?? {}) as GithubTriggerState
      const prevStateJson = state.initialized ? JSON.stringify(state) : ''
      const now = Date.now()
      if (state.rateLimitResetAt && now < state.rateLimitResetAt) {
        return null
      }

      const subscribed = (name: string) =>
        instance.events.includes('*') || instance.events.includes(name)
      const isBaseline = !state.initialized
      const seenEventIds = new Set(Array.isArray(state.seenEventIds) ? state.seenEventIds : [])
      // 升级为 seenFailedRunIds（向后兼容旧 seenRunIds）：仅在 run.conclusion === 'failure' 时入集，防止 in_progress -> failure 漏报
      const seenFailedRunIds = new Set(
        Array.isArray(state.seenFailedRunIds)
          ? state.seenFailedRunIds
          : Array.isArray(state.seenRunIds)
            ? state.seenRunIds
            : []
      )

      // 1) 单端点聚合轮询 /events 覆盖 push/pr/issue/comment/release
      const needsEventsStream = [
        'push',
        'pr-opened',
        'pr-updated',
        'issue-opened',
        'issue-comment',
        'release-published',
      ].some(subscribed)

      const eventStats = { ...entry.lastEventStats }
      if (needsEventsStream) {
        const eventsUrl = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/events?per_page=30`
        const res = await requestGithub(
          eventsUrl,
          { authMode: cfg.authMode, tokenEnvVar: cfg.tokenEnvVar },
          state.eventsEtag
        )
        checkRateLimit(res, state)
        if (res.status === 304) {
          // 命中 ETag 缓存，不消耗配额
        } else if (!res.ok) {
          throw new Error(`GitHub events API 返回 HTTP ${res.status}`)
        } else {
          const nextEtag = res.headers?.get?.('etag')
          if (nextEtag) state.eventsEtag = nextEtag
          const items = (await res.json()) as GithubEventItem[]
          if (Array.isArray(items)) {
            let pushCount = 0
            let prCount = 0
            let issueCount = 0
            for (const item of items) {
              if (item?.type === 'PushEvent') pushCount += 1
              else if (item?.type === 'PullRequestEvent') prCount += 1
              else if (item?.type === 'IssuesEvent' || item?.type === 'IssueCommentEvent') issueCount += 1
            }
            eventStats.push = pushCount
            eventStats.pr = prCount
            eventStats.issue = issueCount
            entry.lastEventStats = eventStats

            if (isBaseline) {
              for (const item of items) {
                if (item?.id) seenEventIds.add(String(item.id))
              }
            } else {
              for (const item of [...items].reverse()) {
                if (!item?.id) continue
                const idStr = String(item.id)
                if (seenEventIds.has(idStr)) continue
                seenEventIds.add(idStr)
                if (cfg.ignoreBots !== false && isBotActor(item.actor)) continue
                const mapped = mapGithubEvent(item)
                if (!mapped || !subscribed(mapped.eventName)) continue
                if (!matchesAnyBranch(mapped.branch, cfg.branches)) {
                  continue
                }
                if (
                  cfg.labels?.length &&
                  (!mapped.labels || !mapped.labels.some((l) => cfg.labels!.includes(l)))
                ) {
                  continue
                }
                await emit({
                  eventName: mapped.eventName,
                  trustLevel: 'untrusted-trigger',
                  ts: Date.now(),
                  workspaceId: instance.workspaceId,
                  routerId: instance.routerId,
                  dedupeKey: `github.repo:${cfg.owner}/${cfg.repo}:${mapped.eventName}:${mapped.entityId}:${mapped.updatedAt}`,
                  summary: `[${cfg.owner}/${cfg.repo}] ${mapped.summary}`,
                  payload: {
                    owner: cfg.owner,
                    repo: cfg.repo,
                    actor: item.actor?.login,
                    rawType: item.type,
                    eventId: idStr,
                    payload: item.payload ?? {},
                  },
                })
              }
            }
          }
        }
      }

      // 2) 按需门控查询 /actions/runs?per_page=10（仅订阅 workflow-failed 或查看器活跃租约内或手动刷新时拉取）
      const viewerActive = Boolean(helpers.isViewerActive?.())
      const needsRuns =
        subscribed('workflow-failed') || viewerActive || Boolean(optsPoll?.forceRuns)
      const trackedMap = new Map<string, GithubWorkflowRunItem>()
      if (Array.isArray(state.trackedRuns)) {
        for (const r of state.trackedRuns) {
          if (r?.id !== undefined) trackedMap.set(String(r.id), r)
        }
      }
      const isRunsBaseline = state.baselineCompletedRunIds === undefined
      const baselineCompletedSet = new Set<string>(
        Array.isArray(state.baselineCompletedRunIds) ? state.baselineCompletedRunIds : []
      )
      let baselineCutoffRunId =
        typeof state.baselineCutoffRunId === 'number' && Number.isFinite(state.baselineCutoffRunId)
          ? state.baselineCutoffRunId
          : 0
      if (isRunsBaseline) {
        for (const oldId of seenFailedRunIds) {
          const n = Number(oldId)
          if (Number.isFinite(n) && n > baselineCutoffRunId) baselineCutoffRunId = n
        }
      }
      let runsForSnapshot =
        trackedMap.size > 0
          ? sortAndCapTrackedRuns(trackedMap.values(), 30)
          : entry.lastRuns

      if (needsRuns) {
        const runsUrl = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/runs?per_page=10`
        const etagToSend =
          isRunsBaseline || (!entry.hasFetchedRuns && !Array.isArray(state.trackedRuns))
            ? undefined
            : state.runsEtag
        const res = await requestGithub(
          runsUrl,
          { authMode: cfg.authMode, tokenEnvVar: cfg.tokenEnvVar },
          etagToSend
        )
        checkRateLimit(res, state)
        if (res.status === 304) {
          // 命中缓存，保留持久化触发历史 trackedMap
          entry.hasFetchedRuns = true
          runsForSnapshot = sortAndCapTrackedRuns(trackedMap.values(), 30)
          entry.lastRuns = runsForSnapshot
        } else if (!res.ok) {
          throw new Error(`GitHub actions/runs API 返回 HTTP ${res.status}`)
        } else {
          entry.hasFetchedRuns = true
          const nextEtag = res.headers?.get?.('etag')
          if (nextEtag) state.runsEtag = nextEtag
          const data = (await res.json()) as { workflow_runs?: GithubWorkflowRunItem[] }
          const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : []

          for (const run of runs) {
            if (run?.id === undefined) continue
            const idStr = String(run.id)
            const numId = Number(run.id)
            const status = mapGithubRunStatus(run.status, run.conclusion)
            const isActive = status === 'running' || status === 'queued'
            if (isRunsBaseline) {
              if (isActive) {
                trackedMap.set(idStr, run)
              } else {
                baselineCompletedSet.add(idStr)
                if (Number.isFinite(numId) && numId > baselineCutoffRunId) {
                  baselineCutoffRunId = numId
                }
              }
            } else {
              const isPreTriggerHistory =
                !isActive &&
                !trackedMap.has(idStr) &&
                (baselineCompletedSet.has(idStr) ||
                  (baselineCutoffRunId > 0 && Number.isFinite(numId) && numId <= baselineCutoffRunId))
              if (!isPreTriggerHistory) {
                trackedMap.set(idStr, run)
              }
            }
          }

          runsForSnapshot = sortAndCapTrackedRuns(trackedMap.values(), 30)
          entry.lastRuns = runsForSnapshot

          for (const run of [...runs].reverse()) {
            if (run?.id === undefined) continue
            const idStr = String(run.id)
            // 仅在终态 failure 时才写入 seenFailedRunIds，绝不在 queued/in_progress 阶段提前去重！
            if (run.conclusion !== 'failure') continue
            if (isBaseline) {
              seenFailedRunIds.add(idStr)
              continue
            }
            if (!subscribed('workflow-failed')) continue
            if (seenFailedRunIds.has(idStr)) continue
            seenFailedRunIds.add(idStr)
            if (cfg.ignoreBots !== false && isBotActor(run.actor)) continue
            if (!matchesAnyBranch(run.head_branch, cfg.branches)) {
              continue
            }
            await emit({
              eventName: 'workflow-failed',
              trustLevel: 'untrusted-trigger',
              ts: Date.now(),
              workspaceId: instance.workspaceId,
              routerId: instance.routerId,
              dedupeKey: `github.repo:${cfg.owner}/${cfg.repo}:workflow-failed:${idStr}:${run.updated_at ?? ''}`,
              summary: `[${cfg.owner}/${cfg.repo}] Workflow 失败：${run.name ?? idStr} (${run.head_branch ?? ''})`,
              payload: {
                owner: cfg.owner,
                repo: cfg.repo,
                runId: run.id,
                name: run.name,
                branch: run.head_branch,
                headSha: run.head_sha,
                htmlUrl: run.html_url,
              },
            })
          }
        }
        state.baselineCompletedRunIds = Array.from(baselineCompletedSet).slice(-100)
        state.baselineCutoffRunId = baselineCutoffRunId
        state.trackedRuns = runsForSnapshot
      }

      entry.hasRunningRun = runsForSnapshot.some((r) => {
        const st = mapGithubRunStatus(r.status, r.conclusion)
        return st === 'running' || st === 'queued'
      })

      state.initialized = true
      state.seenEventIds = Array.from(seenEventIds).slice(-200)
      state.seenFailedRunIds = Array.from(seenFailedRunIds).slice(-100)
      delete state.seenRunIds
      // HTTP 304 且状态完全未变时跳过 trigger-state.json 磁盘原子重写
      if (!prevStateJson || JSON.stringify(state) !== prevStateJson) {
        await helpers.setState(state as unknown as Record<string, unknown>)
      }

      const nextPollMs = computeNextPollMs(cfg, viewerActive, entry.hasRunningRun)
      const snapshot = buildProgressSnapshot(
        instance,
        cfg,
        runsForSnapshot,
        eventStats,
        Date.now() + nextPollMs
      )
      helpers.reportProgress?.(snapshot)
      return snapshot
    } catch (err) {
      helpers.reportError(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      entry.polling = false
    }
  }

  return {
    spec: {
      type: 'github.repo',
      source: 'builtin',
      label: 'GitHub 仓库',
      description: '基于 GitHub REST API 聚合 /events 与按需 /actions/runs（支持 ETag 304、匿名 5m 配额保护与 401 token 刷新）',
      trustLevel: 'untrusted-trigger',
      events: [
        { name: 'push', label: '代码推送', description: 'PushEvent' },
        { name: 'pr-opened', label: 'PR 打开', description: 'PullRequestEvent (opened/reopened)' },
        { name: 'pr-updated', label: 'PR 更新', description: 'PullRequestEvent 其他动作' },
        { name: 'issue-opened', label: 'Issue 打开', description: 'IssuesEvent (opened/reopened)' },
        { name: 'issue-comment', label: 'Issue/PR 评论', description: 'IssueCommentEvent' },
        { name: 'release-published', label: 'Release 发布', description: 'ReleaseEvent (published)' },
        { name: 'workflow-failed', label: 'CI 失败', description: 'Actions workflow run failure' },
      ],
      configSchema: GITHUB_REPO_CONFIG_JSON_SCHEMA,
    },
    validateConfig(rawConfig) {
      const res = validateWithSchema(GithubRepoTriggerConfigSchema, rawConfig)
      if (!res.ok) return res
      return { ok: true, data: res.data as unknown as Record<string, unknown> }
    },
    async startInstance(instance, emit, helpers) {
      await this.stopInstance(instance.id)
      const cfgCheck = validateWithSchema(GithubRepoTriggerConfigSchema, instance.config)
      if (!cfgCheck.ok) {
        throw new Error(`github.repo 配置无效: ${cfgCheck.error}`)
      }
      const entry = {
        stopped: false,
        polling: false,
        hasRunningRun: false,
        hasFetchedRuns: false,
        instance,
        emit,
        helpers,
        lastRuns: [] as GithubWorkflowRunItem[],
        lastEventStats: { push: 0, pr: 0, issue: 0 },
      }
      activeEntries.set(instance.id, entry)

      // 首启基线采集
      await runPoll(instance, emit, helpers, entry)
      scheduleNextPoll(instance.id)
    },
    async stopInstance(triggerId) {
      clearJobsCacheForTrigger(triggerId)
      const entry = activeEntries.get(triggerId)
      if (!entry) return
      entry.stopped = true
      if (entry.timer) clearTimeout(entry.timer)
      activeEntries.delete(triggerId)
    },
    onViewerActiveChange(instance, active) {
      const entry = activeEntries.get(instance.id)
      if (!entry || entry.stopped) return
      const cfgCheck = validateWithSchema(GithubRepoTriggerConfigSchema, entry.instance.config)
      const cfg = cfgCheck.ok
        ? cfgCheck.data
        : { authMode: 'gh-cli' as const, pollIntervalMs: 60_000 }
      if (active) {
        if (!entry.hasFetchedRuns && cfg.authMode !== 'anonymous' && !entry.polling) {
          if (entry.timer) clearTimeout(entry.timer)
          entry.timer = undefined
          entry.nextPollAt = undefined
          entry.scheduledDelayMs = undefined
          void runPoll(entry.instance, entry.emit, entry.helpers, entry, { forceRuns: true })
            .catch(() => undefined)
            .finally(() => {
              scheduleNextPoll(instance.id)
            })
          return
        }
        scheduleNextPoll(instance.id, { onlyIfEarlier: true })
        return
      }
      const relaxedDelay = computeNextPollMs(cfg, false, entry.hasRunningRun)
      if (entry.scheduledDelayMs !== undefined && entry.scheduledDelayMs < relaxedDelay) {
        scheduleNextPoll(instance.id)
      }
    },
    async getProgressSnapshot(instance, helpers) {
      const entry = activeEntries.get(instance.id)
      if (!entry) return null
      return runPoll(instance, entry.emit, helpers, entry, { forceRuns: true })
    },
    async fetchItemDetail(instance, itemId) {
      const cfgCheck = validateWithSchema(GithubRepoTriggerConfigSchema, instance.config)
      if (!cfgCheck.ok) return null
      const cfg = cfgCheck.data
      const cacheKey = `${instance.id}:${itemId}`
      const cached = jobsCache.get(cacheKey)
      if (cached && Date.now() < cached.expiresAt) {
        return cached.blocks
      }
      const apiBase = (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
      const url = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/runs/${encodeURIComponent(itemId)}/jobs?per_page=30`
      const res = await requestGithub(url, {
        authMode: cfg.authMode,
        tokenEnvVar: cfg.tokenEnvVar,
      })
      if (!res.ok) {
        return [
          {
            type: 'kv',
            title: 'Jobs 详情',
            rows: [{ label: '加载失败', value: `GitHub jobs API 返回 HTTP ${res.status}` }],
          },
        ]
      }
      const data = (await res.json()) as { jobs?: GithubJobItem[] }
      const jobs = Array.isArray(data?.jobs) ? data.jobs : []
      const steps: TriggerProgressStep[] = []
      for (const job of jobs.slice(0, 12)) {
        steps.push({
          id: `job-${job.id}`,
          label: job.name || `Job #${job.id}`,
          status: mapGithubRunStatus(job.status, job.conclusion),
          durationMs: computeIsoDurationMs(job.started_at, job.completed_at),
        })
        if (Array.isArray(job.steps)) {
          for (const st of job.steps.slice(0, 10)) {
            steps.push({
              id: `step-${job.id}-${st.number ?? st.name}`,
              label: `  · ${st.name || `Step ${st.number ?? ''}`}`,
              status: mapGithubRunStatus(st.status, st.conclusion),
              durationMs: computeIsoDurationMs(st.started_at, st.completed_at),
            })
            if (steps.length >= 40) break
          }
        }
        if (steps.length >= 40) break
      }
      const blocks: TriggerDetailBlock[] = [
        {
          type: 'steps',
          title: `Workflow Jobs (${jobs.length})`,
          steps,
        },
      ]
      setJobsCache(cacheKey, blocks)
      return blocks
    },
    async probe(instance): Promise<TriggerProbeResult> {
      try {
        const cfgCheck = validateWithSchema(GithubRepoTriggerConfigSchema, instance.config)
        if (!cfgCheck.ok) return { ok: false, summary: cfgCheck.error, error: cfgCheck.error }
        const cfg = cfgCheck.data
        const apiBase = (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
        const res = await requestGithub(
          `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`,
          { authMode: cfg.authMode, tokenEnvVar: cfg.tokenEnvVar }
        )
        const remaining = res.headers?.get?.('x-ratelimit-remaining') ?? 'unknown'
        if (!res.ok) {
          return {
            ok: false,
            summary: `GitHub API 返回 HTTP ${res.status}`,
            error: `HTTP ${res.status}`,
            details: { rateLimitRemaining: remaining, authMode: cfg.authMode },
          }
        }
        return {
          ok: true,
          summary: `仓库 ${cfg.owner}/${cfg.repo} 可访问（剩余配额: ${remaining}，模式: ${cfg.authMode}）`,
          details: { rateLimitRemaining: remaining, authMode: cfg.authMode },
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, summary: `探测失败: ${msg}`, error: msg }
      }
    },
  }
}
