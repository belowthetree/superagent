import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  GitLocalTriggerConfigSchema,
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

export type GitCommandRunner = (
  args: string[],
  cwd: string
) => Promise<{ stdout: string; stderr: string }>

interface GitSnapshot {
  headSha: string
  branch: string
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

function hasConflictMarkers(porcelain: string): boolean {
  return porcelain
    .split(/\r?\n/)
    .some((line) => /^(UU|AA|DD|DU|UD|AU|UA)\s/.test(line))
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
    checkDirty: boolean
  ): Promise<GitSnapshot> {
    let headSha = ''
    let commitSubject = ''
    try {
      headSha = (await runner(['rev-parse', 'HEAD'], repoPath)).stdout.trim()
      commitSubject = (await runner(['log', '-1', '--pretty=%s'], repoPath)).stdout.trim()
    } catch {
      // 空仓库尚无提交
    }
    let branch = 'HEAD'
    try {
      branch = (await runner(['symbolic-ref', '--short', 'HEAD'], repoPath)).stdout.trim() || 'HEAD'
    } catch {
      branch = 'HEAD'
    }
    let tags: string[] = []
    try {
      tags = (await runner(['tag', '--list'], repoPath)).stdout
        .split(/\r?\n/)
        .map((t) => t.trim())
        .filter(Boolean)
    } catch {
      tags = []
    }
    const markerConflict =
      fs.existsSync(path.join(gitDir, 'MERGE_HEAD')) ||
      fs.existsSync(path.join(gitDir, 'REBASE_HEAD'))

    let porcelain = ''
    let hasConflict = markerConflict
    if (checkDirty || !markerConflict) {
      try {
        porcelain = (await runner(['status', '--porcelain'], repoPath)).stdout
        if (!hasConflict) hasConflict = hasConflictMarkers(porcelain)
      } catch {
        // 忽略瞬态错误
      }
    }
    const isDirty = porcelain.trim().length > 0
    return { headSha, branch, commitSubject, tags, hasConflict, isDirty }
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
  ): Promise<void> {
    if (entry.stopped || entry.polling) return
    entry.polling = true
    try {
      const checkDirty =
        instance.events.includes('status-dirty') || instance.events.includes('*')
      const snap = await collectSnapshot(repoPath, gitDir, checkDirty)
      const prev = (await helpers.getState()) as Partial<GitSnapshot> & { initialized?: boolean }
      if (!prev.initialized) {
        await helpers.setState({ ...snap, initialized: true })
        return
      }

      const prevTags = new Set(Array.isArray(prev.tags) ? prev.tags : [])
      const subscribed = (name: string) =>
        instance.events.includes('*') || instance.events.includes(name)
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

      await helpers.setState({ ...snap, initialized: true })
    } catch (err) {
      helpers.reportError(err instanceof Error ? err.message : String(err))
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
    async probe(instance): Promise<TriggerProbeResult> {
      try {
        const repoPath = await resolveRepoPath(instance)
        const { gitDir, commonDir } = await resolveGitDirs(repoPath)
        const snap = await collectSnapshot(repoPath, gitDir, true)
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
