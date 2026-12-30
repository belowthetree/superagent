import {
  filterSlashCommands,
  mergeAvailableSlashCommands,
  resolveDirectClientSlashCommand,
} from '@superagent/agent-core/composer-commands'
import type {
  RemoteDirectorySnapshot,
  RemoteSessionSummary,
} from '@superagent/remote-protocol'
import {
  enrichProviderModeOption,
  type AgentSessionMeta,
  type AgentSlashCommand,
  type ProviderModeOption,
} from '@superagent/shared'

export const MOBILE_EXCLUDED_CLIENT_COMMANDS: ReadonlySet<string> = new Set([
  'settings',
  'memory',
  'tools',
])

export function filterMobileSlashCommands(
  providerCommands: readonly AgentSlashCommand[],
  query: string
): AgentSlashCommand[] {
  const merged = mergeAvailableSlashCommands(providerCommands).filter(
    (cmd) =>
      cmd.source !== 'client' ||
      !MOBILE_EXCLUDED_CLIENT_COMMANDS.has(cmd.name.trim().toLowerCase())
  )
  return filterSlashCommands(merged, query)
}

export function resolveMobileSessionComposerState(
  meta: Pick<AgentSessionMeta, 'modelId' | 'modeId' | 'reasoningEffort'> | null | undefined
): { model: string; mode: string; effort: string } {
  return {
    model: meta?.modelId ?? '',
    mode: meta?.modeId ?? '',
    effort: meta?.reasoningEffort ?? '',
  }
}

export type MobileSlashAction =
  | {
      kind: 'router-command'
      routerId: string
      command: 'new' | 'clear' | 'compact'
      arg?: string
      previousSessionId: string
    }
  | { kind: 'replace-tab'; sessionId: string }
  | { kind: 'compact-session'; sessionId: string }
  | { kind: 'create-session'; workspaceId?: string }
  | { kind: 'help' }
  | { kind: 'unsupported'; commandName: string }

export function resolveMobileSlashAction(input: {
  text: string
  hasImages: boolean
  sessionId: string
  meta: Pick<AgentSessionMeta, 'sessionKind' | 'routerId' | 'workspaceId'> | null | undefined
}): MobileSlashAction | null {
  if (input.hasImages) return null
  const direct = resolveDirectClientSlashCommand(input.text)
  if (!direct) return null
  const name = direct.command.name.toLowerCase()
  if (MOBILE_EXCLUDED_CLIENT_COMMANDS.has(name)) {
    return { kind: 'unsupported', commandName: name }
  }
  if (name === 'help') {
    return { kind: 'help' }
  }
  if (name === 'new' || name === 'clear' || name === 'compact') {
    if (input.meta?.sessionKind === 'router' && input.meta.routerId) {
      return {
        kind: 'router-command',
        routerId: input.meta.routerId,
        command: name,
        ...(direct.arg ? { arg: direct.arg } : {}),
        previousSessionId: input.sessionId,
      }
    }
    if (name === 'clear') return { kind: 'replace-tab', sessionId: input.sessionId }
    if (name === 'compact') return { kind: 'compact-session', sessionId: input.sessionId }
    return {
      kind: 'create-session',
      ...(input.meta?.workspaceId ? { workspaceId: input.meta.workspaceId } : {}),
    }
  }
  return { kind: 'unsupported', commandName: name }
}

/**
 * Aligns strictly with doc 16:
 * - Ordinary worker sessions ALWAYS show the horizontal multi-agent tab bar (even with 1 tab).
 * - Router sessions (`sessionKind === 'router'`) ALWAYS hide it.
 */
export function shouldShowMultiAgentTabBar(
  session: Pick<AgentSessionMeta | RemoteSessionSummary, 'sessionKind'> | null | undefined
): boolean {
  if (!session) return false
  return session.sessionKind !== 'router'
}

export interface SessionSiblingTabs {
  groupId?: string
  activeTabs: RemoteSessionSummary[]
  archivedTabs: RemoteSessionSummary[]
}

export function resolveSessionSiblingTabs(
  snapshot: RemoteDirectorySnapshot | null,
  sessionId: string
): SessionSiblingTabs {
  if (!snapshot) return { activeTabs: [], archivedTabs: [] }
  for (const grp of snapshot.sessionGroups) {
    if (
      grp.activeTabs.some((t) => t.id === sessionId) ||
      grp.archivedTabs.some((t) => t.id === sessionId)
    ) {
      return {
        groupId: grp.groupId,
        activeTabs: grp.activeTabs,
        archivedTabs: grp.archivedTabs,
      }
    }
  }
  return { activeTabs: [], archivedTabs: [] }
}

export interface DecoratedModeOption extends ProviderModeOption {
  isDangerous: boolean
}

export function decorateModeOptions(
  modes: readonly ProviderModeOption[] | undefined,
  runtimeHint?: string
): DecoratedModeOption[] {
  if (!modes || modes.length === 0) return []
  return modes.map((m) => {
    const enriched = enrichProviderModeOption(m, runtimeHint)
    return {
      ...enriched,
      isDangerous: Boolean(enriched.isUnattended || enriched.colorTier === 'dangerous'),
    }
  })
}
