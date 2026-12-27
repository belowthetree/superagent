import fsp from 'node:fs/promises'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  DEFAULT_ROUTER_SKILL_POLICY,
  type AgentToolSummary,
  type RouterAgentConfig,
  type RouterSkillDetail,
  type RouterSkillDisabledReason,
  type RouterSkillMeta,
} from '@superagent/shared'
import { RESERVED_CLIENT_SLASH_COMMAND_NAMES } from '../composer-commands'
import { matchToolPattern } from '../tool-registry'
import { BUILTIN_ROUTER_SKILLS } from './skills/builtin-skills'

export const SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
export const MAX_SKILL_FILE_BYTES = 64 * 1024
export const MAX_ALWAYS_ON_CHARS = 8000

const SKILL_CONTAINER_TAG_RE =
  /<(\/?)(available_skills|always_on_skill|invoked_skill|host_instructions|host_turn_context)(?=[\s>/]|$)/gi

function normalizeSingleLine(text: string, maxLen: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

function escapeXmlAttr(text: string): string {
  return text.replace(/["<>]/g, '')
}

function escapeSkillContainerTags(text: string): string {
  return text.replace(SKILL_CONTAINER_TAG_RE, '<\\$1$2')
}

function toStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined
  const out = val
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean)
  return out.length > 0 ? Array.from(new Set(out)) : undefined
}

function toRequiredSources(val: unknown): Array<'mcp' | 'plugin'> | undefined {
  if (!Array.isArray(val)) return undefined
  const out = val.filter((v): v is 'mcp' | 'plugin' => v === 'mcp' || v === 'plugin')
  return out.length > 0 ? Array.from(new Set(out)) : undefined
}

function extractFallbackName(body: string, fallback: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const m = /^#\s+(.+)$/.exec(trimmed)
    if (m && m[1].trim()) return normalizeSingleLine(m[1], 80)
    break
  }
  return fallback
}

function extractFallbackDescription(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    return normalizeSingleLine(trimmed, 160)
  }
  return ''
}

export function parseSkillMarkdown(
  raw: string,
  fallbackId: string,
  filePath?: string
): RouterSkillDetail | null {
  const withoutBom = raw.replace(/^\uFEFF/, '')
  let frontmatter: Record<string, unknown> = {}
  let body = withoutBom

  const fmMatch = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(
    withoutBom
  )
  if (fmMatch) {
    const fmYaml = fmMatch[1] ?? ''
    if (fmYaml.trim().length > 0) {
      try {
        const parsed = parseYaml(fmYaml)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          frontmatter = parsed as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
    body = fmMatch[2] ?? ''
  }

  const trimmedBody = body.trim()
  if (!trimmedBody) return null

  const idRaw =
    typeof frontmatter.id === 'string' && frontmatter.id.trim()
      ? frontmatter.id.trim()
      : fallbackId.trim()
  const id = idRaw.toLowerCase()
  if (!SKILL_ID_RE.test(id)) return null
  if (RESERVED_CLIENT_SLASH_COMMAND_NAMES.has(id)) return null

  const name =
    typeof frontmatter.name === 'string' && frontmatter.name.trim()
      ? normalizeSingleLine(frontmatter.name, 80)
      : extractFallbackName(trimmedBody, id)

  const description =
    typeof frontmatter.description === 'string' && frontmatter.description.trim()
      ? normalizeSingleLine(frontmatter.description, 240)
      : extractFallbackDescription(trimmedBody)

  const tags = toStringArray(frontmatter.tags) ?? []
  const requiredTools = toStringArray(frontmatter.requiredTools)
  const requiredSources = toRequiredSources(frontmatter.requiredSources)
  const routerIds = toStringArray(frontmatter.routerIds)
  const alwaysOn = typeof frontmatter.alwaysOn === 'boolean' ? frontmatter.alwaysOn : false
  const priority =
    typeof frontmatter.priority === 'number' && Number.isFinite(frontmatter.priority)
      ? Math.floor(frontmatter.priority)
      : 40

  return {
    id,
    name,
    description,
    source: 'user',
    tags,
    ...(requiredTools ? { requiredTools } : {}),
    ...(requiredSources ? { requiredSources } : {}),
    ...(routerIds ? { routerIds } : {}),
    ...(alwaysOn ? { alwaysOn: true } : {}),
    priority,
    ...(filePath ? { filePath } : {}),
    content: trimmedBody,
  }
}

export function formatInvokedSkillBlock(skill: RouterSkillDetail): string {
  const safeId = escapeXmlAttr(skill.id)
  const safeName = escapeXmlAttr(skill.name)
  return [
    `<invoked_skill id="${safeId}" name="${safeName}">`,
    '注意：当前轮次已通过用户指令预加载该技能完整正文，请直接遵循以下指引处理任务，无需重复调用 `router.skill.read`。',
    '',
    escapeSkillContainerTags(skill.content),
    `</invoked_skill>`,
  ].join('\n')
}

function isPathInsideDir(baseReal: string, targetReal: string): boolean {
  const rel = path.relative(baseReal, targetReal)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function toMeta(
  detail: RouterSkillDetail,
  evalRes: { enabled: boolean; disabledReason?: RouterSkillDisabledReason }
): RouterSkillMeta {
  const { content: _content, ...meta } = detail
  return {
    ...meta,
    enabled: evalRes.enabled,
    ...(evalRes.disabledReason ? { disabledReason: evalRes.disabledReason } : {}),
  }
}

export class RouterSkillRegistry {
  readonly skillsDir: string
  private readonly builtinSkillsById = new Map<string, RouterSkillDetail>()
  private userSkillsById = new Map<string, RouterSkillDetail>()

  constructor(userdataDir: string) {
    this.skillsDir = path.join(userdataDir, 'agent', 'skills')
    for (const s of BUILTIN_ROUTER_SKILLS) {
      const id = s.id.toLowerCase()
      this.builtinSkillsById.set(id, { ...s, id, tags: [...s.tags] })
    }
  }

  private getMergedSkills(): RouterSkillDetail[] {
    const merged = new Map<string, RouterSkillDetail>()
    for (const [id, skill] of this.builtinSkillsById) {
      merged.set(id, skill)
    }
    for (const [id, skill] of this.userSkillsById) {
      merged.set(id, skill)
    }
    return Array.from(merged.values())
  }

  async reload(): Promise<{ count: number; userCount: number }> {
    const nextUser = new Map<string, RouterSkillDetail>()
    let baseReal: string
    try {
      baseReal = await fsp.realpath(this.skillsDir)
    } catch {
      this.userSkillsById = nextUser
      return { count: this.builtinSkillsById.size, userCount: 0 }
    }

    const loadCandidateFile = async (filePath: string, fallbackId: string) => {
      try {
        const real = await fsp.realpath(filePath)
        if (!isPathInsideDir(baseReal, real)) return
        const stat = await fsp.stat(real)
        if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) return
        const raw = await fsp.readFile(real, 'utf8')
        const parsed = parseSkillMarkdown(raw, fallbackId, real)
        if (!parsed) return
        nextUser.set(parsed.id.toLowerCase(), parsed)
      } catch {
        // 忽略单个损坏或不可读的技能文件
      }
    }

    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = []
    try {
      entries = await fsp.readdir(baseReal, { withFileTypes: true })
    } catch {
      this.userSkillsById = nextUser
      return { count: this.builtinSkillsById.size, userCount: 0 }
    }

    const sortedEntries = [...entries].sort((a, b) => a.name.localeCompare(b.name))
    const flatCandidates: Array<{ filePath: string; fallbackId: string }> = []
    const dirCandidates: Array<{ filePath: string; fallbackId: string }> = []

    for (const entry of sortedEntries) {
      const fullPath = path.join(baseReal, entry.name)
      if (entry.isDirectory()) {
        dirCandidates.push({
          filePath: path.join(fullPath, 'SKILL.md'),
          fallbackId: entry.name,
        })
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        flatCandidates.push({
          filePath: fullPath,
          fallbackId: entry.name.replace(/\.md$/i, ''),
        })
      } else {
        // 兼容符号链接指向目录/文件，仅在 realpath 位于 skillsDir 内时加载
        try {
          const real = await fsp.realpath(fullPath)
          if (!isPathInsideDir(baseReal, real)) continue
          const stat = await fsp.stat(real)
          if (stat.isDirectory()) {
            dirCandidates.push({
              filePath: path.join(real, 'SKILL.md'),
              fallbackId: entry.name,
            })
          } else if (stat.isFile() && /\.md$/i.test(entry.name)) {
            flatCandidates.push({
              filePath: real,
              fallbackId: entry.name.replace(/\.md$/i, ''),
            })
          }
        } catch {
          // 忽略悬空符号链接
        }
      }
    }

    // 固定加载顺序：先平铺 .md，再目录 <id>/SKILL.md（同名时目录形态稳定覆盖平铺文件）
    for (const c of flatCandidates) {
      await loadCandidateFile(c.filePath, c.fallbackId)
    }
    for (const c of dirCandidates) {
      await loadCandidateFile(c.filePath, c.fallbackId)
    }

    this.userSkillsById = nextUser
    return { count: this.getMergedSkills().length, userCount: nextUser.size }
  }

  evaluateSkillForRouter(
    skill: RouterSkillDetail,
    router: RouterAgentConfig,
    allowedTools: ReadonlyArray<Pick<AgentToolSummary, 'name' | 'source'>>
  ): { enabled: boolean; disabledReason?: RouterSkillDisabledReason } {
    const policy = router.skillPolicy ?? DEFAULT_ROUTER_SKILL_POLICY
    if (!policy.enabled) {
      return { enabled: false, disabledReason: 'policy-disabled' }
    }
    if (skill.routerIds && skill.routerIds.length > 0 && !skill.routerIds.includes(router.id)) {
      return { enabled: false, disabledReason: 'router-mismatch' }
    }

    const lowerId = skill.id.toLowerCase()
    const deniedSet = policy.deny
      ? new Set(policy.deny.map((x) => x.trim().toLowerCase()).filter(Boolean))
      : null
    if (deniedSet && deniedSet.has(lowerId)) {
      return { enabled: false, disabledReason: 'denied' }
    }

    const allowedSet =
      policy.allow && policy.allow.length > 0
        ? new Set(policy.allow.map((x) => x.trim().toLowerCase()).filter(Boolean))
        : null
    if (allowedSet && allowedSet.size > 0 && !allowedSet.has(lowerId)) {
      return { enabled: false, disabledReason: 'not-allowed' }
    }

    const hasToolReqs = Boolean(skill.requiredTools && skill.requiredTools.length > 0)
    const hasSourceReqs = Boolean(skill.requiredSources && skill.requiredSources.length > 0)
    if (hasToolReqs) {
      const matchedTool = allowedTools.some((t) =>
        skill.requiredTools!.some((pat) => matchToolPattern(pat, t.name))
      )
      if (!matchedTool) {
        return { enabled: false, disabledReason: 'tools-unavailable' }
      }
    }
    if (hasSourceReqs) {
      const matchedSource = allowedTools.some((t) =>
        skill.requiredSources!.includes(t.source as 'mcp' | 'plugin')
      )
      if (!matchedSource) {
        return { enabled: false, disabledReason: 'tools-unavailable' }
      }
    }

    return { enabled: true }
  }

  private filterAndSort(
    details: RouterSkillDetail[],
    opts?: { query?: string; tag?: string }
  ): RouterSkillDetail[] {
    const q = opts?.query?.trim().toLowerCase() ?? ''
    const tag = opts?.tag?.trim().toLowerCase() ?? ''
    return details
      .filter((detail) => {
        if (tag && !detail.tags.some((t) => t.toLowerCase() === tag)) return false
        if (q) {
          const hit =
            detail.id.toLowerCase().includes(q) ||
            detail.name.toLowerCase().includes(q) ||
            detail.description.toLowerCase().includes(q) ||
            detail.tags.some((t) => t.toLowerCase().includes(q))
          if (!hit) return false
        }
        return true
      })
      .sort((a, b) => {
        const pDiff = (b.priority ?? 0) - (a.priority ?? 0)
        if (pDiff !== 0) return pDiff
        if (a.source !== b.source) {
          return a.source === 'user' ? -1 : 1
        }
        return a.id.localeCompare(b.id)
      })
  }

  listSkillsForRouter(
    router: RouterAgentConfig,
    allowedTools: ReadonlyArray<Pick<AgentToolSummary, 'name' | 'source'>>,
    opts?: { includeDisabled?: boolean; query?: string; tag?: string }
  ): RouterSkillMeta[] {
    const includeDisabled = Boolean(opts?.includeDisabled)
    const filteredDetails = this.filterAndSort(this.getMergedSkills(), opts)
    const out: RouterSkillMeta[] = []
    for (const detail of filteredDetails) {
      const evalRes = this.evaluateSkillForRouter(detail, router, allowedTools)
      if (!includeDisabled && !evalRes.enabled) continue
      out.push(toMeta(detail, evalRes))
    }
    return out
  }

  listAllSkills(opts?: { query?: string; tag?: string }): RouterSkillMeta[] {
    return this.filterAndSort(this.getMergedSkills(), opts).map((detail) =>
      toMeta(detail, { enabled: true })
    )
  }

  readSkillForRouter(
    skillIdOrName: string,
    router: RouterAgentConfig,
    allowedTools: ReadonlyArray<Pick<AgentToolSummary, 'name' | 'source'>>
  ): { ok: true; skill: RouterSkillDetail } | { ok: false; code: string; message: string } {
    const policy = router.skillPolicy ?? DEFAULT_ROUTER_SKILL_POLICY
    if (!policy.enabled) {
      return {
        ok: false,
        code: 'SKILLS_DISABLED',
        message: `路由「${router.name}」已禁用技能系统`,
      }
    }

    const needle = skillIdOrName.trim().toLowerCase()
    if (!needle) {
      return { ok: false, code: 'SKILL_NOT_FOUND', message: '技能 ID 不能为空' }
    }
    const merged = this.getMergedSkills()
    const matched =
      merged.find((s) => s.id.toLowerCase() === needle) ??
      merged.find((s) => s.name.toLowerCase() === needle)
    if (!matched) {
      return {
        ok: false,
        code: 'SKILL_NOT_FOUND',
        message: `未找到技能: ${skillIdOrName}`,
      }
    }

    const evalRes = this.evaluateSkillForRouter(matched, router, allowedTools)
    if (!evalRes.enabled) {
      return {
        ok: false,
        code: 'SKILL_DISABLED',
        message: `技能「${matched.id}」在当前路由下不可用（原因：${evalRes.disabledReason}）`,
      }
    }

    return {
      ok: true,
      skill: {
        ...matched,
        tags: [...matched.tags],
        enabled: true,
      },
    }
  }

  formatPromptBlock(
    router: RouterAgentConfig,
    allowedTools: ReadonlyArray<Pick<AgentToolSummary, 'name' | 'source'>>
  ): string | null {
    const policy = router.skillPolicy ?? DEFAULT_ROUTER_SKILL_POLICY
    if (!policy.enabled) return null

    const enabledMeta = this.listSkillsForRouter(router, allowedTools, { includeDisabled: false })
    if (enabledMeta.length === 0) return null

    const canReadSkillTool = allowedTools.some((t) => t.name === 'router.skill.read')
    const mergedById = new Map(this.getMergedSkills().map((s) => [s.id, s]))
    const sections: string[] = []

    if (canReadSkillTool) {
      const maxItems = Math.max(1, Math.min(64, Math.floor(policy.maxIndexItems ?? 24)))
      const displayed = enabledMeta.slice(0, maxItems)
      const lines: string[] = [
        '<available_skills>',
        '以下是当前路由可用的技能目录（渐进式加载）。在调用不熟悉的某类工具前，先调用 `router.skill.read({ skillId })`（ACP 环境下为 `router__skill__read`）读取完整指引；如需检索更多可用技能可调用 `router.skill.list`。',
      ]
      for (const meta of displayed) {
        const safeName = escapeSkillContainerTags(normalizeSingleLine(meta.name, 80))
        const safeDesc = escapeSkillContainerTags(normalizeSingleLine(meta.description, 240))
        lines.push(`- ${escapeXmlAttr(meta.id)}｜${safeName}：${safeDesc}`)
      }
      if (enabledMeta.length > displayed.length) {
        lines.push(`- （另有 ${enabledMeta.length - displayed.length} 个技能可通过 router.skill.list 查询）`)
      }
      lines.push('</available_skills>')
      sections.push(lines.join('\n'))
    }

    let usedAlwaysOn = 0
    for (const meta of enabledMeta) {
      if (!meta.alwaysOn) continue
      const detail = mergedById.get(meta.id)
      if (!detail) continue
      const remaining = MAX_ALWAYS_ON_CHARS - usedAlwaysOn
      if (remaining <= 0) break
      const snippet =
        detail.content.length <= remaining
          ? detail.content
          : `${detail.content.slice(0, remaining)}\n…（已截断）`
      usedAlwaysOn += snippet.length
      sections.push(
        [
          `<always_on_skill id="${escapeXmlAttr(detail.id)}" name="${escapeXmlAttr(detail.name)}">`,
          escapeSkillContainerTags(snippet),
          `</always_on_skill>`,
        ].join('\n')
      )
    }

    return sections.length > 0 ? sections.join('\n\n') : null
  }

  resolveDirectInvocation(
    prompt: string,
    router: RouterAgentConfig,
    allowedTools: ReadonlyArray<Pick<AgentToolSummary, 'name' | 'source'>>
  ): { skill: RouterSkillDetail; arg: string } | null {
    const trimmed = prompt.trim()
    if (!trimmed.startsWith('/')) return null
    const rest = trimmed.slice(1)
    if (!rest) return null
    const spaceIdx = rest.search(/\s/)
    const token = (spaceIdx >= 0 ? rest.slice(0, spaceIdx) : rest).trim()
    if (!token) return null
    const lowerToken = token.toLowerCase()
    if (RESERVED_CLIENT_SLASH_COMMAND_NAMES.has(lowerToken)) return null
    const arg = spaceIdx >= 0 ? rest.slice(spaceIdx).trim() : ''

    const res = this.readSkillForRouter(token, router, allowedTools)
    if (!res.ok) return null
    return { skill: res.skill, arg }
  }
}
