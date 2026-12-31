import { fuzzyMatchScore, type AgentSlashCommand, type SupportedLocale } from '@superagent/shared'

const CLIENT_SLASH_COMMAND_DESCRIPTIONS_EN: Readonly<Record<string, string>> = {
  new: 'Archive current conversation and restart in place (triggers /new hook in router mode)',
  clear: 'Archive current conversation and restart in place (triggers /clear hook in router mode)',
  compact: 'Compact earlier messages into a summary checkpoint',
  memory: 'Open or close the long-term memory dialog',
  tools: 'Open tool control and external MCP settings',
  usage: 'Open usage and quota monitoring',
  settings: 'Open the Settings window',
  policy: 'Switch agent mode or tool approval policy',
  help: 'Show all available slash commands',
}

export function getSlashCommandDescription(
  cmd: AgentSlashCommand,
  locale: SupportedLocale = 'zh-CN'
): string {
  if (locale === 'en-US' && cmd.source === 'client') {
    return CLIENT_SLASH_COMMAND_DESCRIPTIONS_EN[cmd.name.toLowerCase()] ?? cmd.description
  }
  return cmd.description
}

export const CLIENT_SLASH_COMMANDS: readonly AgentSlashCommand[] = [
  {
    name: 'new',
    description: '清理归档原对话并重新开始（路由中触发 /new 指令钩子）',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
  {
    name: 'clear',
    description: '清理归档原对话并重新开始（路由中触发 /clear 指令钩子）',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
  {
    name: 'compact',
    description: '压缩较早对话为摘要检查点',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
  {
    name: 'memory',
    description: '打开或关闭长期记忆弹窗',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
  {
    name: 'tools',
    description: '打开工具管控与外部 MCP 设置',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
  {
    name: 'usage',
    description: '打开使用情况与配额监控',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
  {
    name: 'settings',
    description: '打开独立设置窗口',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
  {
    name: 'policy',
    aliases: ['mode'],
    argumentHint: '<strict|balanced|trusted>',
    description: '切换模式 / 工具审批策略',
    source: 'client',
    kind: 'command',
    execution: 'insert',
  },
  {
    name: 'help',
    description: '显示所有可用斜杠指令',
    source: 'client',
    kind: 'command',
    execution: 'immediate',
  },
]

export const RESERVED_CLIENT_SLASH_COMMAND_NAMES: ReadonlySet<string> = new Set(
  CLIENT_SLASH_COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]).map((n) =>
    n.trim().toLowerCase()
  )
)

export interface SlashCommandQuery {
  query: string
  start: number
  end: number
}

export function mergeAvailableSlashCommands(
  providerCommands: readonly AgentSlashCommand[],
  clientCommands: readonly AgentSlashCommand[] = CLIENT_SLASH_COMMANDS
): AgentSlashCommand[] {
  const out: AgentSlashCommand[] = []
  const seen = new Set<string>()
  for (const cmd of clientCommands) {
    out.push(cmd)
    seen.add(cmd.name.toLowerCase())
    for (const alias of cmd.aliases ?? []) {
      seen.add(alias.toLowerCase())
    }
  }
  for (const cmd of providerCommands) {
    const key = cmd.name.trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(cmd)
  }
  return out
}

/**
 * 仅在输入开头键入 `/xxx`（且不含换行）时触发斜杠命令补全菜单。
 */
export function detectSlashCommandQuery(
  text: string,
  cursorPos: number = text.length
): SlashCommandQuery | null {
  const clamped = Math.max(0, Math.min(text.length, cursorPos))
  const before = text.slice(0, clamped)
  if (!before.startsWith('/')) return null
  if (/\s/.test(before)) return null
  return {
    query: before.slice(1),
    start: 0,
    end: clamped,
  }
}

export function filterSlashCommands(
  commands: readonly AgentSlashCommand[],
  query: string
): AgentSlashCommand[] {
  const q = query.trim()
  if (!q) return commands.slice()
  const scored: Array<{ cmd: AgentSlashCommand; score: number; idx: number }> = []
  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]
    let bestName = -1
    for (const n of [cmd.name, ...(cmd.aliases ?? [])]) {
      const s = fuzzyMatchScore(n, q)
      if (s >= 0 && (bestName < 0 || s < bestName)) bestName = s
    }
    let score = bestName
    if (bestName < 0 || bestName > 15) {
      const rawDesc = fuzzyMatchScore(cmd.description, q, {
        allowTypo: false,
        strictTightness: true,
      })
      const descScore = rawDesc >= 0 ? rawDesc + 15 : -1
      score =
        bestName >= 0 && descScore >= 0
          ? Math.min(bestName, descScore)
          : bestName >= 0
            ? bestName
            : descScore
    }
    if (score >= 0) scored.push({ cmd, score, idx: i })
  }
  scored.sort((a, b) => a.score - b.score || a.idx - b.idx)
  return scored.map((item) => item.cmd)
}

export function resolveDirectClientSlashCommand(
  text: string
): { command: AgentSlashCommand; rawName: string; arg: string } | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const rest = trimmed.slice(1)
  if (!rest) return null
  const spaceIdx = rest.search(/\s/)
  const name = (spaceIdx >= 0 ? rest.slice(0, spaceIdx) : rest).toLowerCase()
  const arg = spaceIdx >= 0 ? rest.slice(spaceIdx).trim() : ''
  const matched = CLIENT_SLASH_COMMANDS.find(
    (c) =>
      c.name.toLowerCase() === name ||
      (c.aliases ?? []).some((a) => a.toLowerCase() === name)
  )
  if (!matched) return null
  return { command: matched, rawName: name, arg }
}

export function applySlashCommandSelection(
  text: string,
  query: SlashCommandQuery,
  cmd: AgentSlashCommand
): string {
  const tail = text.slice(query.end)
  const suffix = tail.startsWith(' ') ? '' : ' '
  return `/${cmd.name}${suffix}${tail}`
}

export type SlashNewTarget =
  | { kind: 'router'; routerId: string }
  | { kind: 'worker'; workspaceId?: string }

export function resolveSlashNewTarget(input: {
  activeSession?: {
    sessionKind?: 'worker' | 'router'
    routerId?: string
    workspaceId?: string
  } | null
  isSearchRole: boolean
  configuredSearchRouterId?: string
  defaultSearchRouterId: string
}): SlashNewTarget {
  const { activeSession, isSearchRole, configuredSearchRouterId, defaultSearchRouterId } = input
  if (activeSession?.sessionKind === 'router' && activeSession.routerId) {
    return { kind: 'router', routerId: activeSession.routerId }
  }
  if (isSearchRole) {
    const rawRouterId = configuredSearchRouterId
    const routerId = rawRouterId === undefined ? defaultSearchRouterId : rawRouterId.trim()
    if (routerId) {
      return { kind: 'router', routerId }
    }
  }
  return activeSession?.workspaceId
    ? { kind: 'worker', workspaceId: activeSession.workspaceId }
    : { kind: 'worker' }
}

export type ClientSlashResetAction =
  | {
      kind: 'router-command'
      routerId: string
      command: 'new' | 'clear'
      previousSessionId?: string
    }
  | { kind: 'replace-tab'; sessionId: string; command: 'new' | 'clear' }
  | { kind: 'no-active-session'; command: 'new' | 'clear' }
  | { kind: 'archived-session'; command: 'new' | 'clear'; scope: 'session' | 'tab' }

export function resolveClientSlashResetAction(input: {
  command: 'new' | 'clear'
  activeSession?: {
    id?: string
    sessionKind?: 'worker' | 'router'
    routerId?: string
    workspaceId?: string
    archived?: boolean
    tabArchived?: boolean
  } | null
  isSearchRole: boolean
  configuredSearchRouterId?: string
  defaultSearchRouterId: string
}): ClientSlashResetAction {
  const target = resolveSlashNewTarget(input)
  if (target.kind === 'router') {
    const previousSessionId =
      input.activeSession?.sessionKind === 'router' &&
      input.activeSession.routerId === target.routerId &&
      input.activeSession.id
        ? input.activeSession.id
        : undefined
    return {
      kind: 'router-command',
      routerId: target.routerId,
      command: input.command,
      ...(previousSessionId ? { previousSessionId } : {}),
    }
  }
  const activeSession = input.activeSession
  if (!activeSession?.id) {
    return { kind: 'no-active-session', command: input.command }
  }
  if (activeSession.archived) {
    return { kind: 'archived-session', command: input.command, scope: 'session' }
  }
  if (activeSession.tabArchived) {
    return { kind: 'archived-session', command: input.command, scope: 'tab' }
  }
  return { kind: 'replace-tab', sessionId: activeSession.id, command: input.command }
}
