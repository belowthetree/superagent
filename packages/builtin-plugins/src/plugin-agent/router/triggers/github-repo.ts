import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  GithubRepoTriggerConfigSchema,
  matchesAnyBranch,
  validateWithSchema,
  type TriggerInstanceConfig,
  type TriggerProbeResult,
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
  seenRunIds?: string[]
  rateLimitResetAt?: number
}

interface GithubEventItem {
  id: string
  type: string
  actor?: { login?: string; type?: string }
  created_at?: string
  payload?: Record<string, unknown>
}

interface GithubWorkflowRunItem {
  id: number | string
  name?: string
  head_branch?: string
  head_sha?: string
  conclusion?: string
  html_url?: string
  updated_at?: string
  actor?: { login?: string; type?: string }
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
  const timers = new Map<string, { timer?: NodeJS.Timeout; stopped: boolean; polling: boolean }>()

  async function requestGithub(
    url: string,
    cfg: { authMode: 'gh-cli' | 'token-env' | 'anonymous'; tokenEnvVar: string },
    etag?: string
  ): Promise<Response> {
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
      return fetchFn(url, { headers })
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
    entry: { stopped: boolean; polling: boolean }
  ): Promise<void> {
    if (entry.stopped || entry.polling) return
    entry.polling = true
    try {
      const cfgCheck = validateWithSchema(GithubRepoTriggerConfigSchema, instance.config)
      if (!cfgCheck.ok) throw new Error(`github.repo 配置无效: ${cfgCheck.error}`)
      const cfg = cfgCheck.data
      const apiBase = (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
      const state = ((await helpers.getState()) ?? {}) as GithubTriggerState
      const now = Date.now()
      if (state.rateLimitResetAt && now < state.rateLimitResetAt) {
        return
      }

      const subscribed = (name: string) =>
        instance.events.includes('*') || instance.events.includes(name)
      const isBaseline = !state.initialized
      const seenEventIds = new Set(Array.isArray(state.seenEventIds) ? state.seenEventIds : [])
      const seenRunIds = new Set(Array.isArray(state.seenRunIds) ? state.seenRunIds : [])

      // 1) 单端点聚合轮询 /events 覆盖 push/pr/issue/comment/release
      const needsEventsStream = [
        'push',
        'pr-opened',
        'pr-updated',
        'issue-opened',
        'issue-comment',
        'release-published',
      ].some(subscribed)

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

      // 2) 仅在订阅 workflow-failed 时额外查询 /actions/runs
      if (subscribed('workflow-failed')) {
        const runsUrl = `${apiBase}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/runs?status=failure&per_page=10`
        const res = await requestGithub(
          runsUrl,
          { authMode: cfg.authMode, tokenEnvVar: cfg.tokenEnvVar },
          state.runsEtag
        )
        checkRateLimit(res, state)
        if (res.status === 304) {
          // 命中缓存
        } else if (!res.ok) {
          throw new Error(`GitHub actions/runs API 返回 HTTP ${res.status}`)
        } else {
          const nextEtag = res.headers?.get?.('etag')
          if (nextEtag) state.runsEtag = nextEtag
          const data = (await res.json()) as { workflow_runs?: GithubWorkflowRunItem[] }
          const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : []
          if (isBaseline) {
            for (const run of runs) {
              if (run?.id !== undefined) seenRunIds.add(String(run.id))
            }
          } else {
            for (const run of [...runs].reverse()) {
              if (run?.id === undefined) continue
              const idStr = String(run.id)
              if (seenRunIds.has(idStr)) continue
              seenRunIds.add(idStr)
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
        }
      }

      state.initialized = true
      state.seenEventIds = Array.from(seenEventIds).slice(-200)
      state.seenRunIds = Array.from(seenRunIds).slice(-100)
      await helpers.setState(state as unknown as Record<string, unknown>)
    } catch (err) {
      helpers.reportError(err instanceof Error ? err.message : String(err))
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
      const cfg = cfgCheck.data
      const entry: { timer?: NodeJS.Timeout; stopped: boolean; polling: boolean } = {
        stopped: false,
        polling: false,
      }
      timers.set(instance.id, entry)

      // 首启基线采集
      await runPoll(instance, emit, helpers, entry)

      // P2-2：anonymous 模式强制 >= 300_000ms（5 分钟）
      const intervalMs =
        cfg.authMode === 'anonymous'
          ? Math.max(300_000, cfg.pollIntervalMs ?? 300_000)
          : Math.max(15_000, cfg.pollIntervalMs ?? 60_000)
      const timer = setInterval(() => {
        void runPoll(instance, emit, helpers, entry)
      }, intervalMs)
      timer.unref?.()
      entry.timer = timer
    },
    async stopInstance(triggerId) {
      const entry = timers.get(triggerId) as
        | { timer?: NodeJS.Timeout; stopped: boolean }
        | undefined
      if (!entry) return
      entry.stopped = true
      if (entry.timer) clearInterval(entry.timer)
      timers.delete(triggerId)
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
