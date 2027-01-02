import fsp from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentSessionMeta,
  AgentWorkspace,
  RouterAgentConfig,
  RouterWorkspaceScope,
} from '@superagent/shared'

export type ScopeGuardResult<T = true> =
  | { ok: true; value: T }
  | {
      ok: false
      code:
        | 'OUT_OF_SCOPE'
        | 'NOT_FOUND'
        | 'ROUTER_SESSION_FORBIDDEN'
        | 'SCOPE_ESCALATION_FORBIDDEN'
        | 'WORKSPACE_OUT_OF_PARENT_SCOPE'
      message: string
    }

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
  getRouter?(id: string): RouterAgentConfig | null | Promise<RouterAgentConfig | null>
  listChildRouterIds?(parentId: string): string[] | Promise<string[]>
}

function hasDotDotSegment(raw: string): boolean {
  return raw
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => seg === '..')
}

function normalizeTagSet(tags?: string[]): Set<string> {
  return new Set((tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))
}

function parseDoubleStarDirGlob(raw: string): { baseRaw: string } | null {
  const norm = raw.trim().replace(/\\/g, '/')
  if (!norm.endsWith('/**')) return null
  const before = norm.slice(0, -3)
  if (!before) return { baseRaw: '/' }
  if (/[*?]/.test(before)) return null
  return { baseRaw: before }
}

/**
 * 严格末尾单层通配解析：`base/prefix*`（`*` 必须位于末尾、前面不含其他 `*` 或 `?`、后面无尾缀字符）。
 */
function parseSimpleTrailingGlob(raw: string): { baseRaw: string; prefix: string } | null {
  const norm = raw.trim().replace(/\\/g, '/')
  if (norm.includes('**') || norm.includes('?')) return null
  const firstStar = norm.indexOf('*')
  if (firstStar < 0 || firstStar !== norm.length - 1) return null
  const lastSlash = norm.lastIndexOf('/')
  const baseRaw = lastSlash >= 0 ? norm.slice(0, lastSlash) || '/' : ''
  const prefix = lastSlash >= 0 ? norm.slice(lastSlash + 1, -1) : norm.slice(0, -1)
  if (!baseRaw) return null
  return { baseRaw, prefix }
}

async function isPathGlobSubset(parentPatRaw: string, childPatRaw: string): Promise<boolean> {
  const parentPat = parentPatRaw.trim()
  const childPat = childPatRaw.trim()
  if (!parentPat || !childPat) return false
  if (hasDotDotSegment(parentPat) || hasDotDotSegment(childPat)) return false

  // 同模式字面量安全放行（确保默认继承复杂通配模式不误报错）
  if (normalizeForPlatform(parentPat) === normalizeForPlatform(childPat)) {
    return true
  }

  const childHasWildcard = /[*?]/.test(childPat)
  if (!childHasWildcard) {
    const childReal = await resolveRealNormalizedPath(childPat)
    return matchPathGlob(parentPat, childReal)
  }

  const parentHasWildcard = /[*?]/.test(parentPat)
  const parentDouble = parseDoubleStarDirGlob(parentPat)
  const parentSimple = parseSimpleTrailingGlob(parentPat)

  const childDouble = parseDoubleStarDirGlob(childPat)
  if (childDouble) {
    const childBaseReal = await resolveRealNormalizedPath(childDouble.baseRaw)
    if (!parentHasWildcard) {
      const parentBaseReal = await resolveRealNormalizedPath(parentPat)
      return isPathWithinBase(parentBaseReal, childBaseReal)
    }
    if (parentDouble) {
      const parentBaseReal = await resolveRealNormalizedPath(parentDouble.baseRaw)
      return isPathWithinBase(parentBaseReal, childBaseReal)
    }
    return false
  }

  const childSimple = parseSimpleTrailingGlob(childPat)
  if (childSimple) {
    const childBaseReal = await resolveRealNormalizedPath(childSimple.baseRaw)
    if (!parentHasWildcard) {
      const parentBaseReal = await resolveRealNormalizedPath(parentPat)
      return isPathWithinBase(parentBaseReal, childBaseReal)
    }
    if (parentDouble) {
      const parentBaseReal = await resolveRealNormalizedPath(parentDouble.baseRaw)
      return isPathWithinBase(parentBaseReal, childBaseReal)
    }
    if (parentSimple) {
      const parentBaseReal = await resolveRealNormalizedPath(parentSimple.baseRaw)
      const parentPrefix =
        process.platform === 'win32' ? parentSimple.prefix.toLowerCase() : parentSimple.prefix
      const childPrefix =
        process.platform === 'win32' ? childSimple.prefix.toLowerCase() : childSimple.prefix
      return parentBaseReal === childBaseReal && childPrefix.startsWith(parentPrefix)
    }
    return false
  }

  // 其他复杂跨段通配组合：保守静态拒绝
  return false
}

export async function validateWorkspaceMatchesScope(
  scope: RouterWorkspaceScope,
  routerId: string,
  workspace: AgentWorkspace,
  childRouterIds?: string[]
): Promise<boolean> {
  switch (scope.mode) {
    case 'all':
      return true
    case 'explicit':
      return Array.isArray(scope.workspaceIds) && scope.workspaceIds.includes(workspace.id)
    case 'owned':
      if (workspace.ownerRouterId === routerId) return true
      if (workspace.ownerRouterId && childRouterIds?.includes(workspace.ownerRouterId)) {
        return true
      }
      return false
    case 'tags': {
      const want = Array.from(normalizeTagSet(scope.tags))
      if (want.length === 0) return false
      const have = normalizeTagSet(workspace.tags)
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

export async function validateSubrouterScope(
  parent: RouterAgentConfig,
  childScope: RouterWorkspaceScope,
  deps: Pick<ScopeGuardDeps, 'getWorkspace' | 'listChildRouterIds'>
): Promise<ScopeGuardResult<true>> {
  const pScope = parent.scope
  const fail = (message: string): ScopeGuardResult<true> => ({
    ok: false,
    code: 'SCOPE_ESCALATION_FORBIDDEN',
    message,
  })

  if (childScope.includeUngrouped && pScope.mode !== 'all' && !pScope.includeUngrouped) {
    return fail('子路由不能开启 includeUngrouped（父路由未允许访问未分组会话）')
  }

  if (childScope.allowCreateWorkspace && !pScope.allowCreateWorkspace) {
    return fail('子路由不能开启 allowCreateWorkspace（父路由未获准创建工作区）')
  }

  if (childScope.allowCreateWorkspace && pScope.allowedRootPaths && pScope.allowedRootPaths.length > 0) {
    if (!childScope.allowedRootPaths || childScope.allowedRootPaths.length === 0) {
      return fail('父路由限制了 allowedRootPaths，子路由开启创建工作区时必须指定其子集')
    }
    const parentBases = await Promise.all(pScope.allowedRootPaths.map((p) => resolveRealNormalizedPath(p)))
    for (const childPath of childScope.allowedRootPaths) {
      if (hasDotDotSegment(childPath)) {
        return fail(`allowedRootPaths 禁止包含 .. 路径片段: ${childPath}`)
      }
      const childReal = await resolveRealNormalizedPath(childPath)
      if (!parentBases.some((pb) => isPathWithinBase(pb, childReal))) {
        return fail(`子路由 allowedRootPaths 超出父路由允许范围: ${childPath}`)
      }
    }
  } else if (childScope.allowedRootPaths) {
    for (const childPath of childScope.allowedRootPaths) {
      if (hasDotDotSegment(childPath)) {
        return fail(`allowedRootPaths 禁止包含 .. 路径片段: ${childPath}`)
      }
    }
  }

  if (childScope.delegateToRouterIds && childScope.delegateToRouterIds.length > 0) {
    const parentDelegates = new Set(pScope.delegateToRouterIds ?? [])
    for (const tid of childScope.delegateToRouterIds) {
      if (!parentDelegates.has(tid)) {
        return fail(`子路由 delegateToRouterIds 超出父路由白名单: ${tid}`)
      }
    }
  }

  if (childScope.mode === 'path-glob') {
    for (const pat of childScope.pathPatterns ?? []) {
      if (hasDotDotSegment(pat)) {
        return fail(`pathPatterns 禁止包含 .. 路径片段: ${pat}`)
      }
    }
  }

  switch (pScope.mode) {
    case 'all':
      return { ok: true, value: true }

    case 'explicit': {
      if (childScope.mode !== 'explicit') {
        return fail(
          `父路由作用域为 explicit 时，子路由仅允许 explicit 子集（禁止 ${childScope.mode}）`
        )
      }
      const parentSet = new Set(pScope.workspaceIds ?? [])
      for (const id of childScope.workspaceIds ?? []) {
        if (!parentSet.has(id)) {
          return fail(`子路由 workspaceIds 超出父路由范围: ${id}`)
        }
      }
      return { ok: true, value: true }
    }

    case 'tags': {
      if (childScope.mode === 'owned') {
        return { ok: true, value: true }
      }
      if (childScope.mode === 'explicit') {
        for (const wsId of childScope.workspaceIds ?? []) {
          const ws = await deps.getWorkspace(wsId)
          if (!ws || !(await validateWorkspaceMatchesScope(pScope, parent.id, ws))) {
            return fail(`子路由显式工作区 ${wsId} 不满足父路由 tags 作用域约束`)
          }
        }
        return { ok: true, value: true }
      }
      if (childScope.mode === 'tags') {
        const P = normalizeTagSet(pScope.tags)
        const C = normalizeTagSet(childScope.tags)
        if (P.size === 0 || C.size === 0) {
          return fail('tags 作用域下的父子标签集合均不能为空')
        }
        const pMatch = pScope.tagMatch ?? 'any'
        const cMatch = childScope.tagMatch ?? 'any'
        if (pMatch === 'all' && cMatch === 'all') {
          if (![...P].every((t) => C.has(t))) {
            return fail('父子均为 tagMatch=all 时，必须满足 parent.tags ⊆ child.tags')
          }
          return { ok: true, value: true }
        }
        if (pMatch === 'all' && cMatch === 'any') {
          if (!(P.size === 1 && C.size === 1 && [...P].every((t) => C.has(t)))) {
            return fail('父为 tagMatch=all 且子为 tagMatch=any 时，仅当 |parent.tags|=1 且集合完全相等时合法')
          }
          return { ok: true, value: true }
        }
        if (pMatch === 'any' && cMatch === 'any') {
          if (![...C].every((t) => P.has(t))) {
            return fail('父子均为 tagMatch=any 时，必须满足 child.tags ⊆ parent.tags')
          }
          return { ok: true, value: true }
        }
        // pMatch === 'any' && cMatch === 'all'
        if (![...C].some((t) => P.has(t))) {
          return fail('父为 tagMatch=any 且子为 tagMatch=all 时，必须满足 child.tags ∩ parent.tags ≠ ∅')
        }
        return { ok: true, value: true }
      }
      return fail(`父路由作用域为 tags 时，子路由不允许使用 mode=${childScope.mode}`)
    }

    case 'path-glob': {
      if (childScope.mode === 'owned') {
        return { ok: true, value: true }
      }
      const parentPats = pScope.pathPatterns ?? []
      if (parentPats.length === 0) {
        return fail('父路由 path-glob 模式为空，无法派生子路由作用域')
      }
      if (childScope.mode === 'explicit') {
        for (const wsId of childScope.workspaceIds ?? []) {
          const ws = await deps.getWorkspace(wsId)
          if (!ws || !(await validateWorkspaceMatchesScope(pScope, parent.id, ws))) {
            return fail(`子路由显式工作区 ${wsId} 不满足父路由 path-glob 约束`)
          }
        }
        return { ok: true, value: true }
      }
      if (childScope.mode === 'path-glob') {
        const childPats = childScope.pathPatterns ?? []
        if (childPats.length === 0) {
          return fail('子路由 pathPatterns 不能为空')
        }
        for (const cp of childPats) {
          let covered = false
          for (const pp of parentPats) {
            if (await isPathGlobSubset(pp, cp)) {
              covered = true
              break
            }
          }
          if (!covered) {
            return fail(`子路由 pathPattern 未被父路由静态覆盖或存在复杂通配: ${cp}`)
          }
        }
        return { ok: true, value: true }
      }
      return fail(`父路由作用域为 path-glob 时，子路由不允许使用 mode=${childScope.mode}`)
    }

    case 'owned': {
      if (childScope.mode === 'owned') {
        return { ok: true, value: true }
      }
      if (childScope.mode === 'explicit') {
        const childIds = deps.listChildRouterIds ? await deps.listChildRouterIds(parent.id) : []
        for (const wsId of childScope.workspaceIds ?? []) {
          const ws = await deps.getWorkspace(wsId)
          const ownedByParent =
            ws && (ws.ownerRouterId === parent.id || (ws.ownerRouterId && childIds.includes(ws.ownerRouterId)))
          if (!ownedByParent) {
            return fail(`父路由作用域为 owned 时，子路由显式工作区 ${wsId} 必须隶属于父路由名下`)
          }
        }
        return { ok: true, value: true }
      }
      return fail(`父路由作用域为 owned 时，子路由仅允许 owned 或 explicit（禁止 ${childScope.mode}）`)
    }

    default:
      return fail(`未知父路由作用域模式: ${String(pScope.mode)}`)
  }
}

export async function clampSubrouterScopeToParent(
  parent: RouterAgentConfig,
  childScope: RouterWorkspaceScope,
  deps: Pick<ScopeGuardDeps, 'getWorkspace' | 'listChildRouterIds'>
): Promise<
  | { ok: true; scope: RouterWorkspaceScope }
  | { ok: false; code: 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE'; message: string }
> {
  const pScope = parent.scope
  let next: RouterWorkspaceScope = structuredClone(childScope)

  if (next.includeUngrouped && pScope.mode !== 'all' && !pScope.includeUngrouped) {
    next.includeUngrouped = false
  }
  if (next.allowCreateWorkspace && !pScope.allowCreateWorkspace) {
    next.allowCreateWorkspace = false
    delete next.allowedRootPaths
  } else if (next.allowCreateWorkspace && pScope.allowedRootPaths && pScope.allowedRootPaths.length > 0) {
    const parentBases = await Promise.all(pScope.allowedRootPaths.map((p) => resolveRealNormalizedPath(p)))
    const filtered: string[] = []
    for (const cp of next.allowedRootPaths ?? []) {
      if (hasDotDotSegment(cp)) continue
      const cr = await resolveRealNormalizedPath(cp)
      if (parentBases.some((pb) => isPathWithinBase(pb, cr))) filtered.push(cp)
    }
    if (filtered.length > 0) {
      next.allowedRootPaths = filtered
    } else {
      next.allowCreateWorkspace = false
      delete next.allowedRootPaths
    }
  }
  if (next.delegateToRouterIds) {
    const parentDelegates = new Set(pScope.delegateToRouterIds ?? [])
    next.delegateToRouterIds = next.delegateToRouterIds.filter((id) => parentDelegates.has(id))
  }

  // 模式无歧义收敛
  if (pScope.mode !== 'all' && next.mode === 'all') {
    const clampedFlags: Partial<RouterWorkspaceScope> = {}
    if (next.includeUngrouped !== undefined) clampedFlags.includeUngrouped = next.includeUngrouped
    if (next.allowCreateWorkspace !== undefined) clampedFlags.allowCreateWorkspace = next.allowCreateWorkspace
    if (next.allowedRootPaths !== undefined) clampedFlags.allowedRootPaths = next.allowedRootPaths
    if (next.delegateToRouterIds !== undefined) clampedFlags.delegateToRouterIds = next.delegateToRouterIds
    next = {
      ...structuredClone(pScope),
      ...clampedFlags,
    }
    if (!next.allowCreateWorkspace) delete next.allowedRootPaths
  } else if (pScope.mode === 'explicit' && next.mode === 'explicit') {
    const parentSet = new Set(pScope.workspaceIds ?? [])
    next.workspaceIds = (next.workspaceIds ?? []).filter((id) => parentSet.has(id))
  } else if (pScope.mode === 'tags' && next.mode === 'tags') {
    const pMatch = pScope.tagMatch ?? 'any'
    const cMatch = next.tagMatch ?? 'any'
    const P = normalizeTagSet(pScope.tags)
    const C = normalizeTagSet(next.tags)
    if (pMatch === 'all' && cMatch === 'all') {
      next.tags = Array.from(new Set([...P, ...C]))
    } else if (pMatch === 'any' && cMatch === 'any') {
      const inter = Array.from(C).filter((t) => P.has(t))
      if (inter.length === 0) {
        return {
          ok: false,
          code: 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE',
          message: '子路由与父路由 tags (any) 无交集，请显式传入新 scope 覆盖后恢复',
        }
      }
      next.tags = inter
    }
  }

  const validated = await validateSubrouterScope(parent, next, deps)
  if (!validated.ok) {
    return {
      ok: false,
      code: 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE',
      message: `${validated.message}（请显式传入新 scope 覆盖后恢复）`,
    }
  }
  return { ok: true, scope: next }
}

export class ScopeGuard {
  private readonly deps: ScopeGuardDeps

  constructor(deps: ScopeGuardDeps) {
    this.deps = deps
  }

  private async resolveParentForSubrouter(
    router: RouterAgentConfig
  ): Promise<{ isSubrouter: boolean; parent: RouterAgentConfig | null }> {
    if (!router.parentRouterId) return { isSubrouter: false, parent: null }
    if (!this.deps.getRouter) return { isSubrouter: true, parent: null }
    const parent = await this.deps.getRouter(router.parentRouterId)
    return { isSubrouter: true, parent: parent ?? null }
  }

  private async isWorkspaceInSelfScope(
    router: RouterAgentConfig,
    workspace: AgentWorkspace
  ): Promise<boolean> {
    const childRouterIds =
      !router.parentRouterId && router.scope.mode === 'owned' && this.deps.listChildRouterIds
        ? await this.deps.listChildRouterIds(router.id)
        : undefined
    return validateWorkspaceMatchesScope(router.scope, router.id, workspace, childRouterIds)
  }

  async isUngroupedAllowed(router: RouterAgentConfig): Promise<boolean> {
    const selfOk = router.scope.mode === 'all' || router.scope.includeUngrouped === true
    if (!selfOk) return false
    const { isSubrouter, parent } = await this.resolveParentForSubrouter(router)
    if (!isSubrouter) return true
    return Boolean(parent && (parent.scope.mode === 'all' || parent.scope.includeUngrouped === true))
  }

  async isWorkspaceInScope(router: RouterAgentConfig, workspace: AgentWorkspace): Promise<boolean> {
    if (!(await this.isWorkspaceInSelfScope(router, workspace))) {
      return false
    }
    const { isSubrouter, parent } = await this.resolveParentForSubrouter(router)
    if (isSubrouter) {
      if (!parent) return false
      return this.isWorkspaceInSelfScope(parent, workspace)
    }
    return true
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
    if (await this.isUngroupedAllowed(router)) {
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
    if (await this.isUngroupedAllowed(router)) {
      return { ok: true, value: members }
    }
    return {
      ok: false,
      code: 'OUT_OF_SCOPE',
      message: `路由「${router.name}」无权访问未分组会话组 ${cleanTarget}`,
    }
  }

  private async assertPathAllowedForSelfCreate(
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

  async assertPathAllowedForCreate(
    router: RouterAgentConfig,
    rootPath?: string
  ): Promise<ScopeGuardResult<true>> {
    const selfRes = await this.assertPathAllowedForSelfCreate(router, rootPath)
    if (!selfRes.ok) return selfRes
    const { isSubrouter, parent } = await this.resolveParentForSubrouter(router)
    if (isSubrouter) {
      if (!parent) {
        return {
          ok: false,
          code: 'OUT_OF_SCOPE',
          message: `子路由「${router.name}」缺少有效父路由，已拒绝创建工作区`,
        }
      }
      const parentRes = await this.assertPathAllowedForSelfCreate(parent, rootPath)
      if (!parentRes.ok) {
        return {
          ok: false,
          code: 'WORKSPACE_OUT_OF_PARENT_SCOPE',
          message: parentRes.message,
        }
      }
    }
    return { ok: true, value: true }
  }

  assertDelegateAllowed(
    router: RouterAgentConfig,
    targetRouterId: string,
    opts?: { targetRouter?: RouterAgentConfig | null; parentRouter?: RouterAgentConfig | null }
  ): ScopeGuardResult<true> {
    if (targetRouterId === router.id) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE',
        message: '禁止路由自我委托，避免递归死锁',
      }
    }
    // 父路由 -> 自身受控子路由 自动免白名单放行
    if (opts?.targetRouter?.parentRouterId === router.id) {
      return { ok: true, value: true }
    }
    // 子路由 -> 自身父路由 自动免白名单放行
    if (router.parentRouterId && targetRouterId === router.parentRouterId) {
      return { ok: true, value: true }
    }
    const allowList = router.scope.delegateToRouterIds ?? []
    if (!allowList.includes(targetRouterId)) {
      return {
        ok: false,
        code: 'OUT_OF_SCOPE',
        message: `路由「${router.name}」未获准向路由 ${targetRouterId} 委托任务`,
      }
    }
    // 子路由委托平级路由时，同时受父路由 delegateToRouterIds 交集约束
    if (router.parentRouterId) {
      let parent = opts?.parentRouter
      if (parent === undefined && this.deps.getRouter) {
        const maybeParent = this.deps.getRouter(router.parentRouterId)
        if (maybeParent && !(maybeParent instanceof Promise)) {
          parent = maybeParent
        }
      }
      if (!parent) {
        return {
          ok: false,
          code: 'OUT_OF_SCOPE',
          message: `子路由「${router.name}」缺少父路由上下文，已拒绝向平级路由 ${targetRouterId} 委托`,
        }
      }
      const parentAllow = parent.scope.delegateToRouterIds ?? []
      if (!parentAllow.includes(targetRouterId)) {
        return {
          ok: false,
          code: 'OUT_OF_SCOPE',
          message: `父路由「${parent.name}」未获准向路由 ${targetRouterId} 委托任务`,
        }
      }
    }
    return { ok: true, value: true }
  }

  private async assertRepoPathInSelfScope(
    router: RouterAgentConfig,
    repoPath: string,
    targetReal: string
  ): Promise<ScopeGuardResult<string>> {
    if (router.scope.mode === 'all') {
      return { ok: true, value: targetReal }
    }
    const allWorkspaces = await this.deps.listWorkspaces()
    const allowedWs: AgentWorkspace[] = []
    for (const ws of allWorkspaces) {
      if (await this.isWorkspaceInSelfScope(router, ws)) {
        allowedWs.push(ws)
      }
    }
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

  async assertRepoPathInScope(
    router: RouterAgentConfig,
    repoPath: string
  ): Promise<ScopeGuardResult<string>> {
    const targetReal = await resolveRealNormalizedPath(repoPath)
    const selfRes = await this.assertRepoPathInSelfScope(router, repoPath, targetReal)
    if (!selfRes.ok) return selfRes
    const { isSubrouter, parent } = await this.resolveParentForSubrouter(router)
    if (isSubrouter) {
      if (!parent) {
        return {
          ok: false,
          code: 'OUT_OF_SCOPE',
          message: `子路由「${router.name}」缺少有效父路由，已拒绝访问仓库路径 ${repoPath}`,
        }
      }
      const parentRes = await this.assertRepoPathInSelfScope(parent, repoPath, targetReal)
      if (!parentRes.ok) return parentRes
    }
    return { ok: true, value: targetReal }
  }
}
