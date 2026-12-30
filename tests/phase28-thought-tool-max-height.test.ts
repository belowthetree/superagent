import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentSessionMessage, AgentToolCallRecord } from '@superagent/shared'
import {
  collectWorkDisclosureIds,
  createExpansionState,
  groupWorkBlockRuns,
  hasOpenDisclosureForIds,
  isGroupExpanded,
  isItemExpanded,
  resolveDraftTurnContinuity,
  shouldFoldCompletedTurn,
  toggleGroupExpanded,
  toggleItemExpanded,
} from '../packages/builtin-plugins/src/plugin-agent/conversation-folding'

describe('Phase 28: Paseo-style folding and max display heights for thoughts and tool calls', () => {
  it('groups consecutive thoughts/tools, keeps checklists standalone, and preserves expansion continuity', () => {
    const blocks: NonNullable<AgentSessionMessage['blocks']> = [
      { kind: 'thought', id: 'th-empty', text: '   \n  ' },
      { kind: 'thought', id: 'th-1', text: 'Inspecting files' },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-1',
          name: 'read_file',
          source: 'builtin',
          risk: 'read',
          kind: 'read',
          args: { path: 'a.ts' },
          status: 'ok',
        },
      },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-todo',
          name: 'todo_write',
          source: 'acp',
          risk: 'read',
          kind: 'todo',
          args: {},
          status: 'running',
          detail: { type: 'todo', todos: [{ content: 'Step 1', status: 'in_progress' }] },
        },
      },
      { kind: 'text', id: 'tx-1', text: 'Halfway update' },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-2',
          name: 'shell',
          source: 'builtin',
          risk: 'mutate',
          kind: 'execute',
          args: { command: 'ls' },
          status: 'running',
        },
      },
    ]

    const items = groupWorkBlockRuns(blocks, { isLive: true })
    expect(items).toHaveLength(4)
    expect(items[0]).toMatchObject({
      kind: 'work-run',
      id: 'th-1',
      isGroup: true,
      isLoading: false,
    })
    expect(items[1]).toMatchObject({ kind: 'standalone-tool' })
    expect(items[2]).toMatchObject({ kind: 'text' })
    expect(items[3]).toMatchObject({
      kind: 'work-run',
      id: 'tc-2',
      isGroup: false,
      isLoading: true,
    })

    expect(shouldFoldCompletedTurn([])).toBe(false)
    expect(shouldFoldCompletedTurn([{ kind: 'thought', id: 't1', text: 'only one' }])).toBe(false)
    expect(
      shouldFoldCompletedTurn([
        { kind: 'thought', id: 't1', text: 'first' },
        { kind: 'thought', id: 't2', text: 'second' },
      ])
    ).toBe(true)
    expect(
      shouldFoldCompletedTurn([
        {
          kind: 'tool-call',
          toolCall: {
            id: 'tc-x',
            name: 'read_file',
            source: 'builtin',
            risk: 'read',
            kind: 'read',
            args: {},
            status: 'ok',
          },
        },
      ])
    ).toBe(true)

    let state = createExpansionState()
    expect(isItemExpanded(state, 'tc-2', false)).toBe(false)
    expect(isGroupExpanded(state, 'tc-2')).toBe(false)

    // Expanding a lone standalone item also marks its group ID open for continuity
    state = toggleItemExpanded(state, { itemId: 'tc-2', standalone: true, defaultExpanded: false })
    expect(isItemExpanded(state, 'tc-2', false)).toBe(true)
    expect(isGroupExpanded(state, 'tc-2')).toBe(true)
    expect(hasOpenDisclosureForIds(state, collectWorkDisclosureIds(blocks))).toBe(true)

    state = toggleGroupExpanded(state, 'tc-2')
    expect(isGroupExpanded(state, 'tc-2')).toBe(false)

    state = toggleItemExpanded(state, { itemId: 'tc-2', standalone: true, defaultExpanded: false })
    expect(isItemExpanded(state, 'tc-2', false)).toBe(false)
    expect(isGroupExpanded(state, 'tc-2')).toBe(false)
  })

  it('caps ToolCallDetailsView with pinned header, overscroll-contain, and borderless attachment', async () => {
    const detailModPath = '../packages/builtin-plugins/src/plugin-agent/ToolCallDetailsView.tsx'
    const { ToolCallDetailsView, TOOL_CALL_DETAIL_MAX_HEIGHT_PX } = (await import(
      detailModPath
    )) as {
      TOOL_CALL_DETAIL_MAX_HEIGHT_PX: number
      ToolCallDetailsView: React.FC<{
        call: AgentToolCallRecord
        cwd?: string
        maxHeight?: number
        borderless?: boolean
      }>
    }

    expect(TOOL_CALL_DETAIL_MAX_HEIGHT_PX).toBe(300)

    const longText = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join('\n')
    const cases: AgentToolCallRecord[] = [
      {
        id: 'c-edit',
        name: 'edit_file',
        source: 'acp',
        risk: 'mutate',
        kind: 'edit',
        args: {},
        status: 'ok',
        detail: {
          type: 'edit',
          filePath: 'src/a.ts',
          oldString: longText,
          newString: `${longText}\nadded`,
        },
      },
      {
        id: 'c-shell',
        name: 'shell',
        source: 'acp',
        risk: 'mutate',
        kind: 'execute',
        args: {},
        status: 'ok',
        detail: { type: 'shell', command: 'echo test', output: longText, exitCode: 0 },
      },
      {
        id: 'c-read',
        name: 'read_file',
        source: 'acp',
        risk: 'read',
        kind: 'read',
        args: {},
        status: 'ok',
        detail: { type: 'read', filePath: 'src/b.ts', content: longText, offset: 1 },
      },
      {
        id: 'c-todo',
        name: 'todo_write',
        source: 'acp',
        risk: 'read',
        kind: 'todo',
        args: {},
        status: 'running',
        detail: {
          type: 'todo',
          todos: Array.from({ length: 20 }, (_, i) => ({
            content: `Task ${i + 1}`,
            status: 'pending' as const,
          })),
        },
      },
      {
        id: 'c-plan',
        name: 'update_plan',
        source: 'acp',
        risk: 'read',
        kind: 'plan',
        args: {},
        status: 'running',
        detail: {
          type: 'plan',
          steps: Array.from({ length: 20 }, (_, i) => ({
            title: `Step ${i + 1}`,
            status: 'pending' as const,
          })),
        },
      },
      {
        id: 'c-json',
        name: 'custom.tool',
        source: 'builtin',
        risk: 'read',
        args: { payload: longText },
        result: { output: longText },
        status: 'ok',
      },
    ]

    for (const call of cases) {
      const html = renderToStaticMarkup(React.createElement(ToolCallDetailsView, { call }))
      expect(html).toContain('data-tool-call-details="true"')
      expect(html).toContain('max-height:300px')
      expect(html).toContain('data-tool-call-details-body="true"')
      expect(html).toContain('overflow-y-auto')
      expect(html).toContain('overscroll-contain')

      const nameIdx = html.indexOf(call.name)
      const bodyIdx = html.indexOf('data-tool-call-details-body="true"')
      expect(nameIdx).toBeGreaterThan(-1)
      expect(bodyIdx).toBeGreaterThan(nameIdx)
    }

    const borderlessHtml = renderToStaticMarkup(
      React.createElement(ToolCallDetailsView, { call: cases[0], borderless: true, maxHeight: 200 })
    )
    const borderlessRootTag = borderlessHtml.slice(0, borderlessHtml.indexOf('>') + 1)
    expect(borderlessRootTag).toContain('rounded-b-lg border-t')
    expect(borderlessRootTag).toContain('max-height:200px')
    expect(borderlessRootTag).not.toContain('border:1px solid var(--desk-separator)')

    const searchHtml = renderToStaticMarkup(
      React.createElement(ToolCallDetailsView, {
        call: {
          id: 'c-search',
          name: 'search_files',
          source: 'builtin',
          risk: 'read',
          kind: 'search',
          args: {},
          status: 'ok',
          detail: {
            type: 'search',
            query: 'foo',
            filePaths: Array.from({ length: 30 }, (_, i) => `src/file-${i}.ts`),
          },
        },
      })
    )
    expect(searchHtml).toContain('max-h-36')
  })

  it('folds live groups and completed turns like Paseo with bounded scrollers', async () => {
    const streamModPath = '../packages/builtin-plugins/src/plugin-agent/ConversationStream.tsx'
    const {
      ConversationStream,
      THOUGHT_ACTIVE_MAX_HEIGHT_PX,
      THOUGHT_MAX_HEIGHT_PX,
      TOOL_CALL_GROUP_MAX_HEIGHT_PX,
    } = (await import(streamModPath)) as {
      THOUGHT_ACTIVE_MAX_HEIGHT_PX: number
      THOUGHT_MAX_HEIGHT_PX: number
      TOOL_CALL_GROUP_MAX_HEIGHT_PX: number
      ConversationStream: React.FC<{
        messages: readonly AgentSessionMessage[]
        draft: {
          runId: string
          sessionId: string
          runtimeId: string
          startedAt: number
          blocks: AgentSessionMessage['blocks']
        } | null
        starterPrompts: readonly string[]
        onSelectStarterPrompt: () => void
        errorBanner: null
        onFallbackToBuiltin: () => void
        initialExpandedIds?: readonly string[]
      }>
    }

    expect(THOUGHT_ACTIVE_MAX_HEIGHT_PX).toBe(180)
    expect(THOUGHT_MAX_HEIGHT_PX).toBe(260)
    expect(TOOL_CALL_GROUP_MAX_HEIGHT_PX).toBe(460)

    const liveGroupBlocks: NonNullable<AgentSessionMessage['blocks']> = [
      { kind: 'thought', id: 'th-1', text: 'First live thought' },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-1',
          name: 'read_file',
          source: 'builtin',
          risk: 'read',
          kind: 'read',
          args: { path: 'a.ts' },
          status: 'ok',
        },
      },
      { kind: 'text', id: 'tx-mid', text: 'INTERMEDIATE_TEXT_UNCAPPED' },
      { kind: 'thought', id: 'th-lone', text: 'Lone active reasoning preview' },
    ]

    // 1. Default collapsed: group row folded, lone active thought collapsed with preview
    const liveCollapsedHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: [],
        draft: {
          runId: 'r-live',
          sessionId: 's-live',
          runtimeId: 'builtin',
          startedAt: Date.now(),
          blocks: liveGroupBlocks,
        },
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(liveCollapsedHtml).toContain('data-tool-call-group="true"')
    expect(liveCollapsedHtml).toContain('data-tool-call-group-id="th-1"')
    expect(liveCollapsedHtml).not.toContain('data-work-blocks-scroller="live"')
    expect(liveCollapsedHtml).toContain('INTERMEDIATE_TEXT_UNCAPPED')
    expect(liveCollapsedHtml).toContain('Lone active reasoning preview')
    expect(liveCollapsedHtml).not.toContain('data-thought-content="true"')

    // 2. Expanded live group + expanded lone active thought -> bounded scrollers with overscroll-contain
    const liveExpandedHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: [],
        draft: {
          runId: 'r-live',
          sessionId: 's-live',
          runtimeId: 'builtin',
          startedAt: Date.now(),
          blocks: liveGroupBlocks,
        },
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        initialExpandedIds: ['th-1', 'th-lone'],
      })
    )
    expect(liveExpandedHtml).toContain('data-work-blocks-scroller="live"')
    expect(liveExpandedHtml).toContain('max-height:460px')
    expect(liveExpandedHtml).toContain('overscroll-contain')
    expect(liveExpandedHtml).toContain('data-thought-content="true"')
    expect(liveExpandedHtml).toContain('data-thought-active="true"')
    expect(liveExpandedHtml).toContain('max-height:180px')
    // Children inside an expanded group start collapsed
    expect(liveExpandedHtml).not.toContain('First live thought\n')

    // 3. Completed turn with lone thought + final reply -> direct collapsed ThoughtRow (no TurnSummary)
    const loneThoughtTurnHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: [
          { id: 'u-solo', role: 'user', content: 'hi', createdAt: 1 },
          {
            id: 'a-solo',
            role: 'assistant',
            content: '',
            createdAt: 2,
            blocks: [
              { kind: 'thought', id: 'th-solo', text: 'Simple thought' },
              { kind: 'text', id: 'tx-solo', text: 'SOLO_REPLY' },
            ],
          },
        ],
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(loneThoughtTurnHtml).not.toContain('data-turn-summary="true"')
    expect(loneThoughtTurnHtml).toContain('思考过程')
    expect(loneThoughtTurnHtml).toContain('SOLO_REPLY')

    // 4. Completed turn with tools + final reply -> TurnSummary, expanding into 460px history rail
    const turnMsgs: AgentSessionMessage[] = [
      { id: 'u-full', role: 'user', content: 'work', createdAt: 1 },
      {
        id: 'a-full',
        role: 'assistant',
        content: '',
        createdAt: 2,
        blocks: [
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc-f1',
              name: 'read_file',
              source: 'builtin',
              risk: 'read',
              kind: 'read',
              args: { path: 'x.ts' },
              status: 'ok',
            },
          },
          { kind: 'text', id: 'tx-full', text: 'FINAL_REPLY' },
        ],
      },
    ]
    const collapsedTurnHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: turnMsgs,
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(collapsedTurnHtml).toContain('data-turn-summary="true"')
    expect(collapsedTurnHtml).not.toContain('data-work-blocks-scroller="history"')
    expect(collapsedTurnHtml).toContain('FINAL_REPLY')

    const expandedTurnHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: turnMsgs,
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        initialExpandedIds: ['u-full'],
      })
    )
    expect(expandedTurnHtml).toContain('data-work-blocks-scroller="history"')
    expect(expandedTurnHtml).toContain('max-height:460px')
    expect(expandedTurnHtml).toContain('overscroll-contain')

    // 5. Tool-only turn with 2+ calls folds into a group while standalone todo stays visible and collapsed
    const toolOnlyMsgs: AgentSessionMessage[] = [
      {
        id: 'a-tools',
        role: 'assistant',
        content: '',
        createdAt: 1,
        blocks: [
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc-o1',
              name: 'read_file',
              source: 'builtin',
              risk: 'read',
              kind: 'read',
              args: { path: '1.ts' },
              status: 'ok',
            },
          },
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc-o2',
              name: 'shell',
              source: 'builtin',
              risk: 'mutate',
              kind: 'execute',
              args: { command: 'ls' },
              status: 'ok',
            },
          },
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc-o-todo',
              name: 'todo_write',
              source: 'acp',
              risk: 'read',
              kind: 'todo',
              args: {},
              status: 'running',
              detail: {
                type: 'todo',
                todos: [{ content: 'KEEP_VISIBLE_TODO', status: 'in_progress' }],
              },
            },
          },
        ],
      },
    ]
    const toolOnlyHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: toolOnlyMsgs,
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(toolOnlyHtml).toContain('data-tool-call-group="true"')
    expect(toolOnlyHtml).toContain('任务清单')
    expect(toolOnlyHtml).toContain('0/1')
    expect(toolOnlyHtml).not.toContain('KEEP_VISIBLE_TODO')
    expect(toolOnlyHtml).not.toContain('data-tool-call-details="true"')
    expect(toolOnlyHtml).not.toContain('aria-expanded="true"')

    const toolOnlyExpandedTodoHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: toolOnlyMsgs,
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        initialExpandedIds: ['tc-o-todo'],
      })
    )
    expect(toolOnlyExpandedTodoHtml).toContain('KEEP_VISIBLE_TODO')

    // 6. Live streaming draft with thought, plan, todo, and tool calls never auto-expands
    const liveMixedBlocks: NonNullable<AgentSessionMessage['blocks']> = [
      { kind: 'thought', id: 'th-mix', text: 'LIVE_THOUGHT_DETAIL_TEXT' },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-mix-read',
          name: 'read_file',
          source: 'builtin',
          risk: 'read',
          kind: 'read',
          args: { path: 'index.ts' },
          status: 'ok',
        },
      },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-mix-plan',
          name: 'plan',
          source: 'acp',
          risk: 'read',
          kind: 'plan',
          title: '执行计划',
          args: {},
          status: 'running',
          detail: {
            type: 'plan',
            steps: [
              { title: 'PLAN_STEP_DONE', status: 'completed' },
              { title: 'PLAN_STEP_OPEN', status: 'in_progress' },
            ],
          },
        },
      },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-mix-todo',
          name: 'todo_write',
          source: 'acp',
          risk: 'read',
          kind: 'todo',
          args: {},
          status: 'running',
          detail: {
            type: 'todo',
            todos: [{ content: 'LIVE_TODO_DETAIL', status: 'pending' }],
          },
        },
      },
    ]

    const liveMixedCollapsedHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: [],
        draft: {
          runId: 'r-mix',
          sessionId: 's-mix',
          runtimeId: 'acp-test',
          startedAt: Date.now(),
          blocks: liveMixedBlocks,
        },
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(liveMixedCollapsedHtml).not.toContain('aria-expanded="true"')
    expect(liveMixedCollapsedHtml).not.toContain('data-thought-content="true"')
    expect(liveMixedCollapsedHtml).not.toContain('data-tool-call-details="true"')
    expect(liveMixedCollapsedHtml).not.toContain('data-work-blocks-scroller="live"')
    expect(liveMixedCollapsedHtml).not.toContain('PLAN_STEP_DONE')
    expect(liveMixedCollapsedHtml).not.toContain('PLAN_STEP_OPEN')
    expect(liveMixedCollapsedHtml).not.toContain('LIVE_TODO_DETAIL')
    expect(liveMixedCollapsedHtml).toContain('1/2')
    const planButtons = liveMixedCollapsedHtml.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? []
    const planButton = planButtons.find((btn) => btn.includes('执行计划'))
    expect(planButton).toBeDefined()
    expect(planButton!.match(/执行计划/g)).toHaveLength(1)

    const liveMixedExpandedHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: [],
        draft: {
          runId: 'r-mix',
          sessionId: 's-mix',
          runtimeId: 'acp-test',
          startedAt: Date.now(),
          blocks: liveMixedBlocks,
        },
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        initialExpandedIds: ['th-mix', 'tc-mix-plan', 'tc-mix-todo'],
      })
    )
    expect(liveMixedExpandedHtml).toContain('data-work-blocks-scroller="live"')
    expect(liveMixedExpandedHtml).toContain('PLAN_STEP_DONE')
    expect(liveMixedExpandedHtml).toContain('PLAN_STEP_OPEN')
    expect(liveMixedExpandedHtml).toContain('LIVE_TODO_DETAIL')
  })

  it('preserves pending streaming disclosure IDs across async draft -> null + loadSession gap', () => {
    const draftBlocks: NonNullable<AgentSessionMessage['blocks']> = [
      { kind: 'thought', id: 'th-async-1', text: 'Working...' },
      {
        kind: 'tool-call',
        toolCall: {
          id: 'tc-async-1',
          name: 'read_file',
          source: 'builtin',
          risk: 'read',
          kind: 'read',
          args: { path: 'a.ts' },
          status: 'ok',
        },
      },
    ]

    // 1. Streaming draft records disclosure IDs
    const duringDraft = resolveDraftTurnContinuity({
      draftBlocks,
      pendingDraftIds: [],
      expansion: createExpansionState(),
      turns: [],
    })
    expect(duringDraft).toEqual({
      nextPendingDraftIds: ['th-async-1', 'tc-async-1'],
      turnIdToExpand: null,
    })

    // 2. run-done sets draft=null before async loadSession updates turns:
    //    when a disclosure is open, pendingDraftIds MUST be retained.
    const openState = toggleItemExpanded(createExpansionState(), {
      itemId: 'tc-async-1',
      standalone: true,
      defaultExpanded: false,
    })
    const duringAsyncGap = resolveDraftTurnContinuity({
      draftBlocks: null,
      pendingDraftIds: duringDraft.nextPendingDraftIds,
      expansion: openState,
      turns: [{ id: 'turn-older', blocks: [] }],
    })
    expect(duringAsyncGap).toEqual({
      nextPendingDraftIds: ['th-async-1', 'tc-async-1'],
      turnIdToExpand: null,
    })

    // 3. loadSession resolves and adds the persisted turn -> expands turn and clears pending IDs
    const afterLoadSession = resolveDraftTurnContinuity({
      draftBlocks: null,
      pendingDraftIds: duringAsyncGap.nextPendingDraftIds,
      expansion: openState,
      turns: [
        { id: 'turn-older', blocks: [] },
        { id: 'turn-new', blocks: draftBlocks },
      ],
    })
    expect(afterLoadSession).toEqual({
      nextPendingDraftIds: [],
      turnIdToExpand: 'turn-new',
    })

    // 4. When no disclosure was open during streaming -> immediately clears on draft=null
    const nothingOpen = resolveDraftTurnContinuity({
      draftBlocks: null,
      pendingDraftIds: duringDraft.nextPendingDraftIds,
      expansion: createExpansionState(),
      turns: [{ id: 'turn-older', blocks: [] }],
    })
    expect(nothingOpen).toEqual({
      nextPendingDraftIds: [],
      turnIdToExpand: null,
    })

    // 5. A new draft arriving before loadSession replaces pendingDraftIds cleanly
    const nextDraftBlocks: NonNullable<AgentSessionMessage['blocks']> = [
      { kind: 'thought', id: 'th-next-run', text: 'Next turn' },
    ]
    const replacedByNewDraft = resolveDraftTurnContinuity({
      draftBlocks: nextDraftBlocks,
      pendingDraftIds: duringAsyncGap.nextPendingDraftIds,
      expansion: openState,
      turns: [{ id: 'turn-older', blocks: [] }],
    })
    expect(replacedByNewDraft).toEqual({
      nextPendingDraftIds: ['th-next-run'],
      turnIdToExpand: null,
    })
  })

  it('keeps scrollbars visible for overflowing reply containers and preserves .no-scrollbar opt-out', async () => {
    const fsp = await import('node:fs/promises')
    const path = await import('node:path')
    const streamModPath = '../packages/builtin-plugins/src/plugin-agent/ConversationStream.tsx'
    const { ConversationStream } = (await import(streamModPath)) as {
      ConversationStream: React.FC<{
        messages: AgentSessionMessage[]
        draft: null
        starterPrompts: string[]
        onSelectStarterPrompt: (prompt: string) => void
        errorBanner: null
        onFallbackToBuiltin: () => void
        initialExpandedIds?: string[]
      }>
    }

    const html = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: [
          { id: 'u-sb', role: 'user', content: 'show scroll', createdAt: 1 },
          {
            id: 'a-sb',
            role: 'assistant',
            content: '',
            createdAt: 2,
            blocks: [
              { kind: 'thought', id: 'th-sb', text: 'Long thought process' },
              {
                kind: 'tool-call',
                toolCall: {
                  id: 'tc-sb',
                  name: 'read_file',
                  source: 'builtin',
                  risk: 'read',
                  kind: 'read',
                  args: { path: 'a.ts' },
                  status: 'ok',
                },
              },
              { kind: 'text', id: 'tx-sb', text: 'Final answer' },
            ],
          },
        ],
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        initialExpandedIds: ['u-sb', 'th-sb'],
      })
    )

    expect(html).toContain('data-conversation-scroller="true"')
    expect(html).toMatch(/data-conversation-scroller="true"[^>]*desk-reply-scroll/)
    expect(html).toMatch(/data-work-blocks-scroller="history"[^>]*pr-1\.5[^>]*desk-reply-scroll/)
    expect(html).toMatch(/data-thought-content="true"[^>]*desk-reply-scroll/)

    const css = await fsp.readFile(
      path.join(process.cwd(), 'packages/client-shell/src/styles.css'),
      'utf8'
    )
    const thumbBlock = css.match(/::-webkit-scrollbar-thumb\s*\{[^}]*\}/)?.[0] ?? ''
    expect(thumbBlock).toBeTruthy()
    expect(thumbBlock).not.toContain('background-color: transparent')
    expect(css).toContain('.desk-reply-scroll::-webkit-scrollbar-track')
    expect(css).toContain('.desk-reply-scroll::-webkit-scrollbar-thumb')
    expect(css).toContain('.no-scrollbar::-webkit-scrollbar')
  })
})
