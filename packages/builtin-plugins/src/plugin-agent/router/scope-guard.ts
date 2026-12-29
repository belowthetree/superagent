import fsp from 'node:fs/promises'
import path from 'node:path'
import type { AgentSessionMeta, AgentWorkspace, RouterAgentConfig } from '@superagent/shared'

export type ScopeGuardResult<T = true> =
  | { ok: true; value: T }
  | { ok: false; code: 'OUT_OF_SCOPE' | 'NOT_FOUND' | 'ROUTER_SESSION_FORBIDDEN'; message: string }

function normalizeForPlatform(p: string): string {
  const posix = p.replace(/\\/g, '/')
  const trimmed = posix.length > 1 ? posix.replace(/\/+$/, '') : posix
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/**
 * 解析路径的真实规范路径（Windows 下兼容大小写、`\`/`/` 混用、symlink 与 junction）。
 * 对于尚不存在的目标目录，向上回溯至最近存在的父目录执行 `realpath` 后再拼回尾段。
 */
export async function resolveRealNormalizedPath(rawPath: string): Promise<string> {
  const abs = path.resolve(rawPath)
  const tail: string[] = []
  let cur = abs
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const real = await fsp.realpath(cur)
      const joined = tail.length > 0 ? path.join(real, ...tail.reverse()) : real
      return normalizeForPlatform(joined)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return normalizeForPlatform(abs)
      }
      const parent = path.dirname(cur)
      if (parent === cur) {
        return normalizeForPlatform(abs)
      }
      tail.push(path.basename(cur))
      cur = parent
    }
  }
}

export function isPathWithinBase(baseReal: string, targetReal: string): boolean {
  const normBase = normalizeForPlatform(baseReal)
  const normTarget = normalizeForPlatform(targetReal)
  if (normBase === normTarget) return true
  if (process.platform === 'win32') {
    const baseDrive = /^[a-z]:/i.exec(normBase)?.[0]
    const targetDrive = /^[a-z]:/i.exec(normTarget)?.[0]
    if (baseDrive && targetDrive && baseDrive !== targetDrive) return false
  }
  const rel = path.posix.relative(normBase, normTarget)
  return rel === '' || (!rel.startsWith('..') && !path.posix.isAbsolute(rel))
}

function globToRegExp(glob: string): RegExp {
  let re = '^'
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re)
}

export async function matchPathGlob(pattern: string, targetReal: string): Promise<boolean> {
  const raw = pattern.trim()
  if (!raw) return false
  const normPatRaw = raw.replace(/\\/g, '/')
  const wildcardIdx = normPatRaw.search(/[*?]/)
  if (wildcardIdx < 0) {
    const patReal = await resolveRealNormalizedPath(raw)
    return isPathWithinBase(patReal, targetReal)
  }
  const prefixRaw = normPatRaw.slice(0, wildcardIdx)
  const lastSlash = prefixRaw.lastIndexOf('/')
  const baseRaw = lastSlash >= 0 ? prefixRaw.slice(0, lastSlash) || '/' : ''
  const restRaw = lastSlash >= 0 ? normPatRaw.slice(lastSlash + 1) : normPatRaw
  if (baseRaw) {
    const baseReal = await resolveRealNormalizedPath(baseRaw)
    if (!isPathWithinBase(baseReal, targetReal)) return false
    const fullPat = normalizeForPlatform(`${baseReal}/${restRaw}`)
    return globToRegExp(fullPat).test(targetReal)
  }
  return globToRegExp(normalizeForPlatform(normPatRaw)).test(targetReal)
}

export interface ScopeGuardDeps {
  getWorkspace(id: string): Promise<AgentWorkspace | null>
  listWorkspaces(): Promise<AgentWorkspace[]>
  getSession(id: string): Promise<AgentSessionMeta | null>
  listSessions(): Promise<AgentSessionMeta[]>
}

export class ScopeGuard {
  private readonly deps: ScopeGuardDeps

  constructor(deps: ScopeGuardDeps) {
    this.deps = deps
  }

  async isWorkspaceInScope(router: RouterAgentConfig, workspace: AgentWorkspace): Promise<boolean> {
    const scope = router.scope
    switch (scope.mode) {
      case 'all':
        return true
      case 'explicit':
        return Array.isArray(scope.workspaceIds) && scope.workspaceIds.includes(workspace.id)
      case 'owned':
        return workspace.ownerRouterId === router.id
      case 'tags': {
        const want = (scope.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)
        if (want.length === 0) return false
        const have = new Set((workspace.tags ?? []).map((t) => t.trim().toLowerCase()))
        return scope.tagMatch === 'all'
          ? want.every((t) => have.has(t))
          : want.some((t) => have.has(t))
      }
      case 'path-glob': {
        if (!workspace.rootPath) return false
        const patterns = scope.pathPatterns ?? []
        if (patterns.length === 0) return false
        const real = await resolveRealNormalizedPath(workspace.rootPath)
        for (const pat of patterns) {
          if (await matchPathGlob(pat, real)) return true
        }
        return false
      }
      default:
        return false
    }
  }

  async filterWorkspacesInScope(
    router: RouterAgentConfig,
    workspaces: AgentWorkspace[]
  ): Promise<AgentWorkspace[]> {
    const out: AgentWorkspace[] = []
    for (const ws of workspaces) {
      if (await this.isWorkspaceInScope(router, ws)) {
        out.push(ws)
      }
    }
    return out
  }

  async assertWorkspaceInScope(
    router: RouterAgentConfig,
    workspaceId: string
  ): Promise<ScopeGuardResult<AgentWorkspace>> {
    const ws = await this.deps.getWorkspace(workspaceId)
    if (!ws) {
      return { ok: false, code: 'NOT_FOUND', message: `未找到工作区: ${workspaceId}` }
    }
    const allowed = await this.isWorkspaceInScope(router, ws)
    if (!allowed) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE',
        message: `路由「${router.name}」无权访问工作区 ${workspaceId}`,
      }
    }
    return { ok: true, value: ws }
  }

  async assertSessionInScope(
    router: RouterAgentConfig,
    sessionId: string
  ): Promise<ScopeGuardResult<AgentSessionMeta>> {
    const ses = await this.deps.getSession(sessionId)
    if (!ses) {
      return { ok: false, code: 'NOT_FOUND', message: `未找到会话: ${sessionId}` }
    }
    // P0-4 硬规则：即使 scope.mode === 'all' 也严禁直接操作任何路由会话，避免自派发死锁
    if (ses.sessionKind === 'router') {
      return {
        ok: false,
        code: 'ROUTER_SESSION_FORBIDDEN',
        message: '禁止直接操作路由会话；跨路由协作请使用 router.comm.delegate_router',
      }
    }
    if (ses.workspaceId) {
      const wsRes = await this.assertWorkspaceInScope(router, ses.workspaceId)
      if (!wsRes.ok) return wsRes
      return { ok: true, value: ses }
    }
    if (router.scope.mode === 'all' || router.scope.includeUngrouped === true) {
      return { ok: true, value: ses }
    }
    return {
      ok: false,
      code: 'OUT_OF_SCOPE',
      message: `路由「${router.name}」无权访问未分组会话 ${sessionId}`,
    }
  }

  async assertGroupInScope(
    router: RouterAgentConfig,
    targetId: string
  ): Promise<ScopeGuardResult<AgentSessionMeta[]>> {
    const cleanTarget = targetId.trim()
    if (!cleanTarget) {
      return { ok: false, code: 'NOT_FOUND', message: '目标会话或会话组 ID 不能为空' }
    }
    const all = await this.deps.listSessions()
    let members = all.filter((s) => s.groupId === cleanTarget)
    if (members.length === 0) {
      const single = all.find((s) => s.id === cleanTarget) ?? (await this.deps.getSession(cleanTarget))
      if (!single) {
        return { ok: false, code: 'NOT_FOUND', message: `未找到会话或会话组: ${cleanTarget}` }
      }
      members = single.groupId ? all.filter((s) => s.groupId === single.groupId) : [single]
      if (members.length === 0) members = [single]
    }
    if (members.some((m) => m.sessionKind === 'router')) {
      return {
        ok: false,
        code: 'ROUTER_SESSION_FORBIDDEN',
        message: '禁止直接操作路由会话；跨路由协作请使用 router.comm.delegate_router',
      }
    }
    const wsId = members.find((m) => Boolean(m.workspaceId))?.workspaceId
    if (wsId) {
      const wsRes = await this.assertWorkspaceInScope(router, wsId)
      if (!wsRes.ok) return wsRes
      return { ok: true, value: members }
    }
    if (router.scope.mode === 'all' || router.scope.includeUngrouped === true) {
      return { ok: true, value: members }
    }
    return {
      ok: false,
      code: 'OUT_OF_SCOPE',
      message: `路由「${router.name}」无权访问未分组会话组 ${cleanTarget}`,
    }
  }

  async assertPathAllowedForCreate(
    router: RouterAgentConfig,
    rootPath?: string
  ): Promise<ScopeGuardResult<true>> {
    if (!router.scope.allowCreateWorkspace) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE',
        message: `路由「${router.name}」未获准新建工作区`,
      }
    }
    if (rootPath && router.scope.allowedRootPaths && router.scope.allowedRootPaths.length > 0) {
      const targetReal = await resolveRealNormalizedPath(rootPath)
      for (const base of router.scope.allowedRootPaths) {
        const baseReal = await resolveRealNormalizedPath(base)
        if (isPathWithinBase(baseReal, targetReal)) {
          return { ok: true, value: true }
        }
      }
      return {
        ok: false,
        code: 'OUT_OF_SCOPE',
        message: `路径 ${rootPath} 超出路由允许的工作区根目录白名单`,
      }
    }
    return { ok: true, value: true }
  }

  assertDelegateAllowed(
    router: RouterAgentConfig,
    targetRouterId: string
  ): ScopeGuardResult<true> {
    if (targetRouterId === router.id) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE',
        message: '禁止路由自我委托，避免递归死锁',
      }
    }
    const allowList = router.scope.delegateToRouterIds ?? []
    if (!allowList.includes(targetRouterId)) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE',
        message: `路由「${router.name}」未获准向路由 ${targetRouterId} 委托任务`,
      }
    }
    return { ok: true, value: true }
  }

  async assertRepoPathInScope(
    router: RouterAgentConfig,
    repoPath: string
  ): Promise<ScopeGuardResult<string>> {
    const targetReal = await resolveRealNormalizedPath(repoPath)
    if (router.scope.mode === 'all') {
      return { ok: true, value: targetReal }
    }
    const allWorkspaces = await this.deps.listWorkspaces()
    const allowedWs = await this.filterWorkspacesInScope(router, allWorkspaces)
    for (const ws of allowedWs) {
      if (!ws.rootPath) continue
      const wsReal = await resolveRealNormalizedPath(ws.rootPath)
      if (isPathWithinBase(wsReal, targetReal)) {
        return { ok: true, value: targetReal }
      }
    }
    for (const base of router.scope.allowedRootPaths ?? []) {
      const baseReal = await resolveRealNormalizedPath(base)
      if (isPathWithinBase(baseReal, targetReal)) {
        return { ok: true, value: targetReal }
      }
    }
    for (const pat of router.scope.pathPatterns ?? []) {
      if (await matchPathGlob(pat, targetReal)) {
        return { ok: true, value: targetReal }
      }
    }
    return {
      ok: false,
      code: 'OUT_OF_SCOPE',
      message: `仓库路径 ${repoPath} 超出路由「${router.name}」的范围限制`,
    }
  }
}
