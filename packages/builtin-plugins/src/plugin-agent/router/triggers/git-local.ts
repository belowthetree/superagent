import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  GitLocalTriggerConfigSchema,
  matchesAnyBranch,
  validateWithSchema,
  type TriggerDetailBlock,
  type TriggerInstanceConfig,
  type TriggerProbeResult,
  type TriggerProgressItem,
  type TriggerProgressSnapshot,
} from '@superagent/shared'
import type {
  TriggerEmitFn,
  TriggerProviderRuntime,
  TriggerRuntimeHelpers,
} from '@superagent/host-kernel'

const execFileAsync = promisify(execFile)

export type GitCommandRunner = (
  args: string[],
  cwd: string
) => Promise<{ stdout: string; stderr: string }>

interface GitCommitEntry {
  sha: string
  ts: number
  author: string
  subject: string
}

interface GitSnapshot {
  headSha: string
  branch: string
  ahead: number
  behind: number
  stagedCount: number
  modifiedCount: number
  untrackedCount: number
  unmergedCount: number
  changedFiles: string[]
  recentCommits: GitCommitEntry[]
  commitSubject: string
  tags: string[]
  hasConflict: boolean
  isDirty: boolean
}

interface ActiveGitWatcher {
  timer: NodeJS.Timeout | null
  watchers: fs.FSWatcher[]
  debounceTimer: NodeJS.Timeout | null
  stopped: boolean
  polling: boolean
  repoPath: string
  gitDir: string
  branches?: string[]
  emit: TriggerEmitFn
  helpers: TriggerRuntimeHelpers
  cachedLogHeadSha?: string
  cachedRecentCommits?: GitCommitEntry[]
  cachedCommitSubject?: string
}

const defaultGitRunner: GitCommandRunner = async (args, cwd) => {
  const res = await execFileAsync('git', ['--no-optional-locks', ...args], {
    cwd,
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 2 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
    },
  })
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') }
}

const GIT_LOCAL_CONFIG_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    workspaceId: { type: 'string', description: '绑定的工作区 ID（与 repoPath 至少填一项）' },
    repoPath: { type: 'string', description: '本地 Git 仓库绝对路径（与 workspaceId 至少填一项）' },
    pollIntervalMs: { type: 'number', description: '轮询间隔毫秒（默认 15000，最小 3000）' },
    watchGitDir: { type: 'boolean', description: '是否启用 .git 与 commondir 双目录监听（默认 true）' },
    branches: { type: 'array', items: { type: 'string' }, description: '仅监听指定分支（可选）' },
  },
}

function parsePorcelainV2Status(stdout: string): {
  headSha: string
  branch: string
  ahead: number
  behind: number
  stagedCount: number
  modifiedCount: number
  untrackedCount: number
  unmergedCount: number
  changedFiles: string[]
} {
  let headSha = ''
  let branch = 'HEAD'
  let ahead = 0
  let behind = 0
  let stagedCount = 0
  let modifiedCount = 0
  let untrackedCount = 0
  let unmergedCount = 0
  const changedFiles: string[] = []

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    if (rawLine.startsWith('# branch.oid ')) {
      const val = rawLine.slice('# branch.oid '.length).trim()
      if (val && val !== '(initial)') headSha = val
      continue
    }
    if (rawLine.startsWith('# branch.head ')) {
      const val = rawLine.slice('# branch.head '.length).trim()
      branch = !val || val === '(detached)' ? 'HEAD' : val
      continue
    }
    if (rawLine.startsWith('# branch.ab ')) {
      const m = rawLine.match(/\+(\d+)\s+-(\d+)/)
      if (m) {
        ahead = Number(m[1]) || 0
        behind = Number(m[2]) || 0
      }
      continue
    }
    if (rawLine.startsWith('1 ') || rawLine.startsWith('2 ')) {
      const parts = rawLine.split(' ')
      const xy = parts[1] ?? '..'
      if (xy[0] && xy[0] !== '.') stagedCount += 1
      if (xy[1] && xy[1] !== '.') modifiedCount += 1
      const filePart = rawLine.startsWith('2 ')
        ? (rawLine.split('\t')[0]?.split(' ').slice(9).join(' ') ?? '')
        : parts.slice(8).join(' ')
      if (filePart && changedFiles.length < 20) changedFiles.push(`${xy} ${filePart}`)
      continue
    }
    if (rawLine.startsWith('u ')) {
      unmergedCount += 1
      const filePart = rawLine.split(' ').slice(10).join(' ')
      if (filePart && changedFiles.length < 20) changedFiles.push(`UU ${filePart}`)
      continue
    }
    if (rawLine.startsWith('? ')) {
      untrackedCount += 1
      const filePart = rawLine.slice(2).trim()
      if (filePart && changedFiles.length < 20) changedFiles.push(`?? ${filePart}`)
    }
  }
  return {
    headSha,
    branch,
    ahead,
    behind,
    stagedCount,
    modifiedCount,
    untrackedCount,
    unmergedCount,
    changedFiles,
  }
}

function parseRecentCommits(stdout: string): GitCommitEntry[] {
  const out: GitCommitEntry[] = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [sha, ct, author, ...rest] = line.split('\x1f')
    if (!sha) continue
    out.push({
      sha: sha.trim(),
      ts: (Number(ct) || 0) * 1000,
      author: (author ?? '').trim(),
      subject: rest.join(' ').trim(),
    })
  }
  return out
}

function buildGitProgressSnapshot(
  instance: TriggerInstanceConfig,
  repoPath: string,
  snap: GitSnapshot
): TriggerProgressSnapshot {
  const items: TriggerProgressItem[] = []
  const shortSha = snap.headSha ? snap.headSha.slice(0, 8) : '(空)'

  if (snap.hasConflict) {
    items.push({
      id: 'conflict',
      title: `检测到合并/变基冲突（${snap.branch}）`,
      subtitle: snap.unmergedCount > 0 ? `${snap.unmergedCount} 个未解决冲突文件` : repoPath,
      status: 'warning',
      actions: [
        {
          id: 'resolve-conflict',
          label: '让路由协助分析冲突',
          kind: 'dispatch-router',
          prompt: `本地仓库 ${repoPath}（分支 ${snap.branch}）检测到合并/变基冲突，请帮助分析状态并给出处理建议。`,
        },
      ],
      updatedAt: Date.now(),
    })
  }

  const detailBlocks: TriggerDetailBlock[] = []
  if (snap.recentCommits.length > 0) {
    detailBlocks.push({
      type: 'timeline',
      title: '最近提交',
      events: snap.recentCommits.map((c) => ({
        ts: c.ts || Date.now(),
        label: `${c.sha.slice(0, 7)} · ${c.subject || '(无标题)'}`,
        detail: c.author || undefined,
      })),
    })
  }
  if (snap.changedFiles.length > 0) {
    detailBlocks.push({
      type: 'kv',
      title: '工作区变更摘要',
      rows: snap.changedFiles.slice(0, 12).map((f) => ({
        label: f.slice(0, 2).trim(),
        value: f.slice(3).trim(),
        mono: true,
      })),
    })
  }

  items.push({
    id: 'repo-status',
    title: `${snap.branch} @ ${shortSha}`,
    subtitle: snap.commitSubject || repoPath,
    status: snap.hasConflict ? 'warning' : snap.isDirty ? 'running' : 'success',
    metrics: [
      { label: '暂存', value: String(snap.stagedCount), tone: snap.stagedCount > 0 ? 'accent' : 'neutral' },
      { label: '修改', value: String(snap.modifiedCount), tone: snap.modifiedCount > 0 ? 'warning' : 'neutral' },
      { label: '未跟踪', value: String(snap.untrackedCount), tone: 'neutral' },
    ],
    actions: [
      {
        id: 'copy-branch',
        label: '复制分支',
        kind: 'copy',
        copyText: snap.branch,
      },
      ...(snap.headSha
        ? [
            {
              id: 'copy-sha',
              label: '复制 SHA',
              kind: 'copy' as const,
              copyText: snap.headSha,
            },
          ]
        : []),
      ...(snap.isDirty
        ? [
            {
              id: 'review-changes',
              label: '让路由检查改动',
              kind: 'dispatch-router' as const,
              prompt: `请检查本地仓库 ${repoPath} 分支 ${snap.branch} 上的当前改动（暂存 ${snap.stagedCount} / 修改 ${snap.modifiedCount} / 未跟踪 ${snap.untrackedCount}）。`,
            },
          ]
        : []),
    ],
    detailBlocks: detailBlocks.length > 0 ? detailBlocks : undefined,
    updatedAt: Date.now(),
  })

  return {
    triggerId: instance.id,
    providerType: instance.providerType,
    overallStatus: snap.hasConflict ? 'warning' : snap.isDirty ? 'running' : 'success',
    headline: `${snap.branch} @ ${shortSha}${snap.hasConflict ? ' · 有冲突' : snap.isDirty ? ' · 有改动' : ' · 干净'}`,
    badges: [
      { label: '分支', value: snap.branch, tone: 'accent' },
      ...(snap.ahead > 0 || snap.behind > 0
        ? [{ label: '同步', value: `↑${snap.ahead} ↓${snap.behind}`, tone: 'neutral' as const }]
        : []),
      { label: '改动', value: `+${snap.stagedCount} ~${snap.modifiedCount} ?${snap.untrackedCount}`, tone: snap.isDirty ? 'warning' : 'success' },
    ],
    items,
    updatedAt: Date.now(),
  }
}

export function createGitLocalTriggerProvider(opts?: {
  runner?: GitCommandRunner
  resolveWorkspacePath?: (workspaceId: string) => Promise<string | undefined>
}): TriggerProviderRuntime {
  const runner = opts?.runner ?? defaultGitRunner
  const active = new Map<string, ActiveGitWatcher>()

  async function resolveRepoPath(
    instance: TriggerInstanceConfig,
    helpers?: TriggerRuntimeHelpers
  ): Promise<string> {
    const cfgCheck = validateWithSchema(GitLocalTriggerConfigSchema, instance.config)
    if (!cfgCheck.ok) {
      throw new Error(`git.local 配置无效: ${cfgCheck.error}`)
    }
    const cfg = cfgCheck.data
    if (cfg.repoPath) return path.resolve(cfg.repoPath)
    if (cfg.workspaceId) {
      const p =
        (await helpers?.resolveWorkspacePath(cfg.workspaceId)) ??
        (await opts?.resolveWorkspacePath?.(cfg.workspaceId))
      if (p) return path.resolve(p)
      throw new Error(`工作区 ${cfg.workspaceId} 未绑定有效 rootPath`)
    }
    throw new Error('git.local 缺少有效的 workspaceId 或 repoPath')
  }

  async function resolveGitDirs(repoPath: string): Promise<{ gitDir: string; commonDir: string }> {
    const res = await runner(['rev-parse', '--git-dir', '--git-common-dir'], repoPath)
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    const gitDir = path.resolve(repoPath, lines[0] ?? '.git')
    const commonDir = path.resolve(repoPath, lines[1] ?? lines[0] ?? '.git')
    return { gitDir, commonDir }
  }

  async function collectSnapshot(
    repoPath: string,
    gitDir: string,
    includeUntracked: boolean,
    includeTags: boolean,
    cacheHolder?: ActiveGitWatcher
  ): Promise<GitSnapshot> {
    // 合并采集：1) git status --porcelain=v2 --branch  2) git log -5（headSha 未变时直接复用缓存跳过子进程）
    let parsed = {
      headSha: '',
      branch: 'HEAD',
      ahead: 0,
      behind: 0,
      stagedCount: 0,
      modifiedCount: 0,
      untrackedCount: 0,
      unmergedCount: 0,
      changedFiles: [] as string[],
    }
    try {
      const statusArgs = [
        'status',
        '--porcelain=v2',
        '--branch',
        includeUntracked ? '--untracked-files=normal' : '--untracked-files=no',
      ]
      const res = await runner(statusArgs, repoPath)
      parsed = parsePorcelainV2Status(res.stdout)
    } catch {
      // 兼容空仓库或测试桩只实现了旧版 rev-parse 的场景
    }

    let recentCommits: GitCommitEntry[] = []
    let commitSubject = ''
    if (
      cacheHolder &&
      parsed.headSha &&
      cacheHolder.cachedLogHeadSha === parsed.headSha &&
      cacheHolder.cachedRecentCommits
    ) {
      recentCommits = cacheHolder.cachedRecentCommits
      commitSubject = cacheHolder.cachedCommitSubject ?? ''
    } else {
      try {
        const logRes = await runner(['log', '-5', '--format=%H%x1f%ct%x1f%an%x1f%s'], repoPath)
        recentCommits = parseRecentCommits(logRes.stdout)
        commitSubject = recentCommits[0]?.subject ?? ''
        if (!parsed.headSha && recentCommits[0]?.sha) {
          parsed.headSha = recentCommits[0].sha
        }
        if (cacheHolder && parsed.headSha) {
          cacheHolder.cachedLogHeadSha = parsed.headSha
          cacheHolder.cachedRecentCommits = recentCommits
          cacheHolder.cachedCommitSubject = commitSubject
        }
      } catch {
        // 空仓库尚无提交
      }
    }

    let tags: string[] = []
    if (includeTags) {
      try {
        tags = (await runner(['tag', '--list'], repoPath)).stdout
          .split(/\r?\n/)
          .map((t) => t.trim())
          .filter(Boolean)
      } catch {
        tags = []
      }
    }

    const markerConflict =
      fs.existsSync(path.join(gitDir, 'MERGE_HEAD')) ||
      fs.existsSync(path.join(gitDir, 'REBASE_HEAD'))
    const hasConflict = markerConflict || parsed.unmergedCount > 0
    const isDirty =
      parsed.stagedCount > 0 ||
      parsed.modifiedCount > 0 ||
      parsed.untrackedCount > 0 ||
      parsed.unmergedCount > 0

    return {
      ...parsed,
      recentCommits,
      commitSubject,
      tags,
      hasConflict,
      isDirty,
    }
  }

  function isBranchAllowed(branch: string, allowed?: string[]): boolean {
    return matchesAnyBranch(branch, allowed)
  }

  async function runPoll(
    instance: TriggerInstanceConfig,
    repoPath: string,
    gitDir: string,
    branches: string[] | undefined,
    emit: TriggerEmitFn,
    helpers: TriggerRuntimeHelpers,
    entry: ActiveGitWatcher
  ): Promise<TriggerProgressSnapshot | null> {
    if (entry.stopped || entry.polling) return null
    entry.polling = true
    try {
      const subscribed = (name: string) =>
        instance.events.includes('*') || instance.events.includes(name)
      const includeUntracked =
        subscribed('status-dirty') || Boolean(helpers.isViewerActive?.())
      const includeTags = subscribed('tag-created')
      const snap = await collectSnapshot(repoPath, gitDir, includeUntracked, includeTags, entry)
      const progressSnap = buildGitProgressSnapshot(instance, repoPath, snap)
      helpers.reportProgress?.(progressSnap)

      const prev = (await helpers.getState()) as Partial<GitSnapshot> & { initialized?: boolean }
      if (!prev.initialized) {
        await helpers.setState({ ...snap, initialized: true })
        return progressSnap
      }

      const prevTags = new Set(Array.isArray(prev.tags) ? prev.tags : [])
      const branchOk = isBranchAllowed(snap.branch, branches)

      if (
        subscribed('branch-switch') &&
        snap.branch &&
        prev.branch &&
        snap.branch !== prev.branch
      ) {
        await emit({
          eventName: 'branch-switch',
          ts: Date.now(),
          workspaceId: instance.workspaceId,
          routerId: instance.routerId,
          dedupeKey: `git.local:${instance.id}:branch-switch:${snap.branch}:${snap.headSha}`,
          summary: `分支切换：${prev.branch} → ${snap.branch}`,
          payload: {
            repoPath,
            fromBranch: prev.branch,
            toBranch: snap.branch,
            headSha: snap.headSha,
          },
        })
      }

      if (
        subscribed('commit') &&
        branchOk &&
        snap.headSha &&
        prev.headSha &&
        snap.headSha !== prev.headSha
      ) {
        const shortSha = snap.headSha.slice(0, 8)
        await emit({
          eventName: 'commit',
          ts: Date.now(),
          workspaceId: instance.workspaceId,
          routerId: instance.routerId,
          dedupeKey: `git.local:${instance.id}:commit:${snap.headSha}`,
          summary: `新提交 ${shortSha} (${snap.branch})：${snap.commitSubject || '(无标题)'}`,
          payload: {
            repoPath,
            branch: snap.branch,
            headSha: snap.headSha,
            prevHeadSha: prev.headSha,
            subject: snap.commitSubject,
          },
        })
      }

      if (subscribed('merge-conflict') && snap.hasConflict && !prev.hasConflict) {
        await emit({
          eventName: 'merge-conflict',
          ts: Date.now(),
          workspaceId: instance.workspaceId,
          routerId: instance.routerId,
          dedupeKey: `git.local:${instance.id}:merge-conflict:${snap.branch}:${snap.headSha}`,
          summary: `检测到合并/变基冲突（${snap.branch}）`,
          payload: { repoPath, branch: snap.branch, headSha: snap.headSha },
        })
      }

      if (subscribed('tag-created')) {
        for (const tag of snap.tags) {
          if (!prevTags.has(tag)) {
            await emit({
              eventName: 'tag-created',
              ts: Date.now(),
              workspaceId: instance.workspaceId,
              routerId: instance.routerId,
              dedupeKey: `git.local:${instance.id}:tag-created:${tag}`,
              summary: `新增 Git Tag：${tag}`,
              payload: { repoPath, tag, branch: snap.branch, headSha: snap.headSha },
            })
          }
        }
      }

      if (subscribed('status-dirty') && branchOk && snap.isDirty && !prev.isDirty) {
        await emit({
          eventName: 'status-dirty',
          ts: Date.now(),
          workspaceId: instance.workspaceId,
          routerId: instance.routerId,
          dedupeKey: `git.local:${instance.id}:status-dirty:${snap.branch}:${Date.now()}`,
          summary: `工作区出现未提交改动（${snap.branch}）`,
          payload: { repoPath, branch: snap.branch, headSha: snap.headSha },
        })
      }

      const tagsUnchanged =
        Array.isArray(prev.tags) &&
        prev.tags.length === snap.tags.length &&
        prev.tags.every((t, idx) => t === snap.tags[idx])
      const stateUnchanged =
        prev.headSha === snap.headSha &&
        prev.branch === snap.branch &&
        prev.ahead === snap.ahead &&
        prev.behind === snap.behind &&
        prev.stagedCount === snap.stagedCount &&
        prev.modifiedCount === snap.modifiedCount &&
        prev.untrackedCount === snap.untrackedCount &&
        prev.unmergedCount === snap.unmergedCount &&
        prev.hasConflict === snap.hasConflict &&
        prev.isDirty === snap.isDirty &&
        tagsUnchanged
      if (!stateUnchanged) {
        await helpers.setState({ ...snap, initialized: true })
      }
      return progressSnap
    } catch (err) {
      helpers.reportError(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      entry.polling = false
    }
  }

  return {
    spec: {
      type: 'git.local',
      source: 'builtin',
      label: '本地 Git 仓库',
      description: '监控本地 Git 仓库提交、分支切换、合并冲突、新增 Tag 与未提交改动（兼容 Worktree 与零锁争抢）',
      trustLevel: 'trusted-user',
      events: [
        { name: 'commit', label: '新提交', description: 'HEAD 提交 SHA 变化' },
        { name: 'branch-switch', label: '分支切换', description: '当前检出分支变化' },
        { name: 'merge-conflict', label: '合并冲突', description: '出现 MERGE_HEAD / REBASE_HEAD 或冲突文件' },
        { name: 'tag-created', label: '新增 Tag', description: '本地创建了新的 Git Tag' },
        { name: 'status-dirty', label: '工作区脏状态', description: '出现未提交改动（默认不勾选）' },
      ],
      configSchema: GIT_LOCAL_CONFIG_JSON_SCHEMA,
    },
    validateConfig(rawConfig) {
      const res = validateWithSchema(GitLocalTriggerConfigSchema, rawConfig)
      if (!res.ok) return res
      return { ok: true, data: res.data as unknown as Record<string, unknown> }
    },
    async startInstance(instance, emit, helpers) {
      await this.stopInstance(instance.id)
      const cfgCheck = validateWithSchema(GitLocalTriggerConfigSchema, instance.config)
      if (!cfgCheck.ok) {
        throw new Error(`git.local 配置无效: ${cfgCheck.error}`)
      }
      const cfg = cfgCheck.data
      const repoPath = await resolveRepoPath(instance, helpers)
      const { gitDir, commonDir } = await resolveGitDirs(repoPath)

      const entry: ActiveGitWatcher = {
        timer: null,
        watchers: [],
        debounceTimer: null,
        stopped: false,
        polling: false,
        repoPath,
        gitDir,
        branches: cfg.branches,
        emit,
        helpers,
      }
      active.set(instance.id, entry)

      // 首启基线采集（不重放历史）
      await runPoll(instance, repoPath, gitDir, cfg.branches, emit, helpers, entry)

      const schedulePoll = () => {
        if (entry.stopped) return
        if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
        entry.debounceTimer = setTimeout(() => {
          void runPoll(instance, repoPath, gitDir, cfg.branches, emit, helpers, entry)
        }, 200)
        entry.debounceTimer.unref?.()
      }

      if (cfg.watchGitDir !== false) {
        const dirsToWatch = new Set([gitDir, commonDir])
        const refsTagsDir = path.join(commonDir, 'refs', 'tags')
        const refsHeadsDir = path.join(commonDir, 'refs', 'heads')
        if (fs.existsSync(refsTagsDir)) dirsToWatch.add(refsTagsDir)
        if (fs.existsSync(refsHeadsDir)) dirsToWatch.add(refsHeadsDir)

        for (const dir of dirsToWatch) {
          try {
            const w = fs.watch(dir, { persistent: false }, () => schedulePoll())
            w.on('error', () => undefined)
            entry.watchers.push(w)
          } catch {
            // 忽略网络盘或权限限制，保留轮询兜底
          }
        }
      }

      const intervalMs = Math.max(3000, cfg.pollIntervalMs ?? 15_000)
      entry.timer = setInterval(() => {
        void runPoll(instance, repoPath, gitDir, cfg.branches, emit, helpers, entry)
      }, intervalMs)
      entry.timer.unref?.()
    },
    async stopInstance(triggerId) {
      const entry = active.get(triggerId)
      if (!entry) return
      entry.stopped = true
      if (entry.timer) clearInterval(entry.timer)
      if (entry.debounceTimer) clearTimeout(entry.debounceTimer)
      for (const w of entry.watchers) {
        try {
          w.close()
        } catch {
          // 忽略
        }
      }
      active.delete(triggerId)
    },
    onViewerActiveChange(instance, isActive) {
      const entry = active.get(instance.id)
      if (!entry || !isActive || entry.stopped) return
      void runPoll(instance, entry.repoPath, entry.gitDir, entry.branches, entry.emit, entry.helpers, entry)
    },
    async getProgressSnapshot(instance, helpers) {
      const entry = active.get(instance.id)
      if (entry) {
        return runPoll(instance, entry.repoPath, entry.gitDir, entry.branches, entry.emit, helpers, entry)
      }
      const repoPath = await resolveRepoPath(instance, helpers)
      const { gitDir } = await resolveGitDirs(repoPath)
      const snap = await collectSnapshot(repoPath, gitDir, true, true)
      return buildGitProgressSnapshot(instance, repoPath, snap)
    },
    async probe(instance): Promise<TriggerProbeResult> {
      try {
        const repoPath = await resolveRepoPath(instance)
        const { gitDir, commonDir } = await resolveGitDirs(repoPath)
        const snap = await collectSnapshot(repoPath, gitDir, true, true)
        return {
          ok: true,
          summary: `仓库可访问：分支 ${snap.branch} @ ${snap.headSha.slice(0, 8) || '(空)'}`,
          details: { repoPath, gitDir, commonDir, ...snap },
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, summary: `探测失败: ${msg}`, error: msg }
      }
    },
  }
}
