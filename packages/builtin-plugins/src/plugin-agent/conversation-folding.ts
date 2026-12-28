import type { AgentMessageBlock, AgentToolCallRecord } from '@superagent/shared'
import { deriveToolCallMeta } from './conversation-model'

/**
 * Pure Paseo-style work-block grouping, turn-folding rules, and immutable disclosure expansion
 * state helpers.
 *
 * NOTE: Keep this module free of `node:*` imports and DOM globals so it compiles under both
 * `tsconfig.node.json` and `tsconfig.web.json` (ES2022).
 */

export type WorkBlock = Extract<AgentMessageBlock, { kind: 'thought' | 'tool-call' }>

export type TimelineRenderItem =
  | {
      kind: 'text'
      key: string
      block: Extract<AgentMessageBlock, { kind: 'text' }>
      index: number
    }
  | {
      kind: 'standalone-tool'
      key: string
      block: Extract<AgentMessageBlock, { kind: 'tool-call' }>
      index: number
    }
  | {
      kind: 'work-run'
      id: string
      blocks: WorkBlock[]
      indices: number[]
      isGroup: boolean
      isLoading: boolean
    }

export interface ConversationExpansionState {
  items: ReadonlyMap<string, boolean>
  groups: ReadonlySet<string>
  turns: ReadonlySet<string>
}

export function getBlockDisclosureId(block: AgentMessageBlock): string {
  return block.kind === 'tool-call' ? block.toolCall.id : block.id
}

export function isChecklistToolCall(call: AgentToolCallRecord): boolean {
  if (call.kind === 'todo' || call.kind === 'plan') return true
  if (call.detail?.type === 'todo' || call.detail?.type === 'plan') return true
  const derivedKind = deriveToolCallMeta(call.name, call.args).kind
  return derivedKind === 'todo' || derivedKind === 'plan'
}

export function isGroupableWorkBlock(block: AgentMessageBlock): block is WorkBlock {
  if (block.kind === 'thought') {
    return block.text.trim().length > 0
  }
  if (block.kind === 'tool-call') {
    return !isChecklistToolCall(block.toolCall)
  }
  return false
}

export function isWorkBlockLoading(block: WorkBlock, isLastLiveBlock: boolean): boolean {
  if (block.kind === 'thought') {
    return isLastLiveBlock
  }
  const status = block.toolCall.status
  return status === 'running' || status === 'pending' || status === 'waiting-approval'
}

/**
 * Groups consecutive thoughts and non-checklist tool calls into Paseo-style `work-run` entries:
 * - 1 item stays a single collapsed row (`isGroup: false`)
 * - 2+ consecutive items fold into one group row (`isGroup: true`) anchored by the first ID
 * - `text` blocks and checklist (`todo`/`plan`) tool calls split runs and remain standalone (collapsed by default)
 * - Empty whitespace-only `thought` blocks are dropped so they never produce phantom groups
 */
export function groupWorkBlockRuns(
  blocks: readonly AgentMessageBlock[],
  opts?: { isLive?: boolean }
): TimelineRenderItem[] {
  const isLive = Boolean(opts?.isLive)
  const lastIdx = blocks.length - 1
  const out: TimelineRenderItem[] = []
  let runBlocks: WorkBlock[] = []
  let runIndices: number[] = []

  const flushRun = () => {
    if (runBlocks.length === 0) return
    const first = runBlocks[0]
    const isLoading = runBlocks.some((blk, i) =>
      isWorkBlockLoading(blk, isLive && runIndices[i] === lastIdx)
    )
    out.push({
      kind: 'work-run',
      id: getBlockDisclosureId(first),
      blocks: runBlocks,
      indices: runIndices,
      isGroup: runBlocks.length > 1,
      isLoading,
    })
    runBlocks = []
    runIndices = []
  }

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]
    if (block.kind === 'thought' && block.text.trim().length === 0) {
      continue
    }
    if (block.kind === 'text') {
      flushRun()
      out.push({
        kind: 'text',
        key: `tx-${i}-${block.id}`,
        block,
        index: i,
      })
      continue
    }
    if (block.kind === 'tool-call' && isChecklistToolCall(block.toolCall)) {
      flushRun()
      out.push({
        kind: 'standalone-tool',
        key: `st-${i}-${block.toolCall.id}`,
        block,
        index: i,
      })
      continue
    }
    runBlocks.push(block)
    runIndices.push(i)
  }
  flushRun()
  return out
}

/**
 * Mirrors Paseo's `collapseTurns`: a completed turn with a single lone thought renders that
 * thought row directly (1 click), while any turn with tools, multiple thoughts, or intermediate
 * text folds behind a single `TurnSummary` row.
 */
export function shouldFoldCompletedTurn(workBlocks: readonly AgentMessageBlock[]): boolean {
  const visible = workBlocks.filter((b) =>
    b.kind === 'thought' ? b.text.trim().length > 0 : true
  )
  if (visible.length === 0) return false
  if (visible.length === 1 && visible[0].kind === 'thought') return false
  return true
}

export function createExpansionState(
  initialExpandedIds?: readonly string[]
): ConversationExpansionState {
  const items = new Map<string, boolean>()
  const groups = new Set<string>()
  const turns = new Set<string>()
  if (initialExpandedIds) {
    for (const id of initialExpandedIds) {
      if (!id) continue
      items.set(id, true)
      groups.add(id)
      turns.add(id)
    }
  }
  return { items, groups, turns }
}

export function isItemExpanded(
  state: ConversationExpansionState,
  itemId: string,
  defaultExpanded = false
): boolean {
  return state.items.get(itemId) ?? defaultExpanded
}

export function isGroupExpanded(
  state: ConversationExpansionState,
  groupId: string
): boolean {
  return state.groups.has(groupId)
}

export function isTurnExpanded(
  state: ConversationExpansionState,
  turnId: string
): boolean {
  return state.turns.has(turnId)
}

/**
 * Toggles an individual disclosure row. Mirrors Paseo's `setCallExpanded`: when toggling a lone
 * `standalone` item, also updates the group set under its ID so it stays open if a second call
 * arrives and promotes it into a group.
 */
export function toggleItemExpanded(
  state: ConversationExpansionState,
  input: { itemId: string; standalone: boolean; defaultExpanded?: boolean }
): ConversationExpansionState {
  const current = state.items.get(input.itemId) ?? (input.defaultExpanded ?? false)
  const nextExpanded = !current
  const nextItems = new Map(state.items)
  nextItems.set(input.itemId, nextExpanded)
  let nextGroups = state.groups
  if (input.standalone) {
    const clonedGroups = new Set(state.groups)
    if (nextExpanded) clonedGroups.add(input.itemId)
    else clonedGroups.delete(input.itemId)
    nextGroups = clonedGroups
  }
  return { items: nextItems, groups: nextGroups, turns: state.turns }
}

export function toggleGroupExpanded(
  state: ConversationExpansionState,
  groupId: string
): ConversationExpansionState {
  const nextGroups = new Set(state.groups)
  if (nextGroups.has(groupId)) nextGroups.delete(groupId)
  else nextGroups.add(groupId)
  return { items: state.items, groups: nextGroups, turns: state.turns }
}

export function toggleTurnExpanded(
  state: ConversationExpansionState,
  turnId: string
): ConversationExpansionState {
  const nextTurns = new Set(state.turns)
  if (nextTurns.has(turnId)) nextTurns.delete(turnId)
  else nextTurns.add(turnId)
  return { items: state.items, groups: state.groups, turns: nextTurns }
}

export function hasOpenDisclosureForIds(
  state: ConversationExpansionState,
  ids: Iterable<string>
): boolean {
  for (const id of ids) {
    if (state.items.get(id) === true || state.groups.has(id)) {
      return true
    }
  }
  return false
}

export function collectWorkDisclosureIds(blocks: readonly AgentMessageBlock[]): string[] {
  const ids: string[] = []
  for (const block of blocks) {
    if (block.kind === 'thought' && block.text.trim().length > 0) {
      ids.push(block.id)
    } else if (block.kind === 'tool-call') {
      ids.push(block.toolCall.id)
    }
  }
  return ids
}

export interface DraftTurnContinuityInput {
  draftBlocks: readonly AgentMessageBlock[] | null
  pendingDraftIds: readonly string[]
  expansion: ConversationExpansionState
  turns: ReadonlyArray<{ id: string; blocks: readonly AgentMessageBlock[] }>
}

export interface DraftTurnContinuityResult {
  nextPendingDraftIds: string[]
  turnIdToExpand: string | null
}

/**
 * Resolves `unfoldedHostIds` continuity across asynchronous `draft -> null` and `loadSession`
 * updates: keeps pending streaming disclosure IDs until either no disclosure was open or the
 * matching persisted turn appears in `turns`.
 */
export function resolveDraftTurnContinuity(
  input: DraftTurnContinuityInput
): DraftTurnContinuityResult {
  if (input.draftBlocks !== null) {
    return {
      nextPendingDraftIds: collectWorkDisclosureIds(input.draftBlocks),
      turnIdToExpand: null,
    }
  }
  if (input.pendingDraftIds.length === 0) {
    return { nextPendingDraftIds: [], turnIdToExpand: null }
  }
  if (!hasOpenDisclosureForIds(input.expansion, input.pendingDraftIds)) {
    return { nextPendingDraftIds: [], turnIdToExpand: null }
  }
  const prevIdSet = new Set(input.pendingDraftIds)
  for (let i = input.turns.length - 1; i >= 0; i -= 1) {
    const turn = input.turns[i]
    if (collectWorkDisclosureIds(turn.blocks).some((id) => prevIdSet.has(id))) {
      return {
        nextPendingDraftIds: [],
        turnIdToExpand: isTurnExpanded(input.expansion, turn.id) ? null : turn.id,
      }
    }
  }
  return {
    nextPendingDraftIds: [...input.pendingDraftIds],
    turnIdToExpand: null,
  }
}
