import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentSessionDetail, AgentSessionMessage } from '@superagent/shared'
import {
  AgentSessionStore,
  buildSessionViewCursor,
  projectSessionDetailForUi,
  sessionViewCursorsMatch,
} from '../packages/builtin-plugins/src/plugin-agent/session-store'
import {
  CONVERSATION_BOTTOM_THRESHOLD_PX,
  INITIAL_VISIBLE_ENTRIES,
  captureSessionScrollSnapshot,
  computeExpandedVisibleStartIndex,
  computeInitialVisibleStartIndex,
  computeRestoredScrollTop,
  isNearBottom,
  isSessionDetailEquivalent,
  removeFromKeepAliveSessionPool,
  saveSessionScrollSnapshot,
  shouldIgnoreProgrammaticScrollEvent,
  touchKeepAliveSessionPool,
  type SessionScrollSnapshot,
} from '../packages/builtin-plugins/src/plugin-agent/conversation-scroll'

describe('conversation-scroll helpers', () => {
  it('captures pinnedToBottom when within threshold and anchor entry when scrolled up', () => {
    expect(
      isNearBottom({
        scrollTop: 1000 - 400 - CONVERSATION_BOTTOM_THRESHOLD_PX,
        scrollHeight: 1000,
        clientHeight: 400,
      })
    ).toBe(true)
    expect(
      isNearBottom({
        scrollTop: 1000 - 400 - CONVERSATION_BOTTOM_THRESHOLD_PX - 1,
        scrollHeight: 1000,
        clientHeight: 400,
      })
    ).toBe(false)

    const entries = [
      { id: 't1', top: -200, bottom: 80 },
      { id: 't2', top: 96, bottom: 320 },
      { id: 't3', top: 336, bottom: 680 },
    ]
    const bottomSnap = captureSessionScrollSnapshot(
      { scrollTop: 1960, scrollHeight: 2400, clientHeight: 400 },
      100,
      entries
    )
    expect(bottomSnap.pinnedToBottom).toBe(true)
    expect(bottomSnap.anchorEntryId).toBeUndefined()
    expect(bottomSnap.distanceFromBottom).toBe(40)

    // First entry with bottom > containerTop + 4 (104) is t2 (top: 96 -> offset: -4)
    const midSnap = captureSessionScrollSnapshot(
      { scrollTop: 820, scrollHeight: 2400, clientHeight: 400 },
      100,
      entries
    )
    expect(midSnap.pinnedToBottom).toBe(false)
    expect(midSnap.scrollTop).toBe(820)
    expect(midSnap.distanceFromBottom).toBe(1180)
    expect(midSnap.anchorEntryId).toBe('t2')
    expect(midSnap.anchorOffsetPx).toBe(-4)

    // Entry starting below containerTop yields positive anchorOffsetPx
    const posSnap = captureSessionScrollSnapshot(
      { scrollTop: 500, scrollHeight: 2400, clientHeight: 400 },
      80,
      [{ id: 't1', top: 102, bottom: 300 }]
    )
    expect(posSnap.anchorEntryId).toBe('t1')
    expect(posSnap.anchorOffsetPx).toBe(22)
  })

  it('restores pinned bottom across height expansion, keeps anchor fixed across async shifts, and falls back when anchor is missing', () => {
    // Unvisited session snaps to maxScrollTop
    expect(
      computeRestoredScrollTop(undefined, {
        scrollTop: 0,
        scrollHeight: 5000,
        clientHeight: 600,
      })
    ).toEqual({ targetScrollTop: 4400, pinnedToBottom: true })

    // Previously pinned bottom snaps to latest real maxScrollTop after content grows
    expect(
      computeRestoredScrollTop(
        { pinnedToBottom: true, scrollTop: 1200, distanceFromBottom: 0 },
        { scrollTop: 1200, scrollHeight: 4800, clientHeight: 600 }
      )
    ).toEqual({ targetScrollTop: 4200, pinnedToBottom: true })

    // Mid-conversation anchor shifted down +220px by async image load above it
    expect(
      computeRestoredScrollTop(
        {
          pinnedToBottom: false,
          scrollTop: 900,
          distanceFromBottom: 1500,
          anchorEntryId: 't5',
          anchorOffsetPx: -12,
        },
        { scrollTop: 900, scrollHeight: 3600, clientHeight: 600 },
        208
      )
    ).toEqual({ targetScrollTop: 1120, pinnedToBottom: false })

    // Missing anchor (e.g. rewind/truncate) falls back to clamped scrollTop
    expect(
      computeRestoredScrollTop(
        {
          pinnedToBottom: false,
          scrollTop: 2800,
          distanceFromBottom: 400,
          anchorEntryId: 'removed-turn',
          anchorOffsetPx: 10,
        },
        { scrollTop: 0, scrollHeight: 1600, clientHeight: 600 },
        null
      )
    ).toEqual({ targetScrollTop: 1000, pinnedToBottom: true })
  })

  it('tracks LRU order, evicts oldest snapshots beyond maxEntries, and ignores matching programmatic scroll events', () => {
    const store = new Map<string, SessionScrollSnapshot>()
    saveSessionScrollSnapshot(
      store,
      's1',
      { pinnedToBottom: false, scrollTop: 100, distanceFromBottom: 500 },
      2
    )
    saveSessionScrollSnapshot(
      store,
      's2',
      { pinnedToBottom: false, scrollTop: 200, distanceFromBottom: 400 },
      2
    )
    // Touch s1 so s2 becomes oldest
    saveSessionScrollSnapshot(
      store,
      's1',
      { pinnedToBottom: false, scrollTop: 150, distanceFromBottom: 450 },
      2
    )
    saveSessionScrollSnapshot(
      store,
      's3',
      { pinnedToBottom: true, scrollTop: 900, distanceFromBottom: 0 },
      2
    )
    expect([...store.keys()]).toEqual(['s1', 's3'])
    expect(store.get('s1')?.scrollTop).toBe(150)

    expect(shouldIgnoreProgrammaticScrollEvent(500, 500)).toBe(true)
    expect(shouldIgnoreProgrammaticScrollEvent(501.5, 500)).toBe(true)
    expect(shouldIgnoreProgrammaticScrollEvent(510, 500)).toBe(false)
    expect(shouldIgnoreProgrammaticScrollEvent(500, null)).toBe(false)
  })

  it('computes tail-windowed start indices around bottom or saved mid-chat anchor', () => {
    const shortEntries = Array.from({ length: 10 }, (_, i) => ({ id: `e${i}` }))
    expect(computeInitialVisibleStartIndex(shortEntries)).toBe(0)

    const longEntries = Array.from({ length: 30 }, (_, i) => ({ id: `e${i}` }))
    expect(computeInitialVisibleStartIndex(longEntries)).toBe(30 - INITIAL_VISIBLE_ENTRIES)
    expect(
      computeInitialVisibleStartIndex(longEntries, {
        pinnedToBottom: false,
        scrollTop: 500,
        distanceFromBottom: 1500,
        anchorEntryId: 'e10',
        anchorOffsetPx: -8,
      })
    ).toBe(6)
    expect(
      computeInitialVisibleStartIndex(longEntries, {
        pinnedToBottom: false,
        scrollTop: 50,
        distanceFromBottom: 2000,
        anchorEntryId: 'e2',
        anchorOffsetPx: 0,
      })
    ).toBe(0)
    expect(
      computeInitialVisibleStartIndex(longEntries, {
        pinnedToBottom: false,
        scrollTop: 1800,
        distanceFromBottom: 400,
        anchorEntryId: 'e28',
        anchorOffsetPx: 0,
      })
    ).toBe(30 - INITIAL_VISIBLE_ENTRIES)

    expect(computeExpandedVisibleStartIndex(14, 16)).toBe(0)
    expect(computeExpandedVisibleStartIndex(25, 16)).toBe(9)
  })

  it('keeps keep-alive mountedIds order stable while evicting least-recently-used tab and supports deletion', () => {
    let pool = { mountedIds: [] as string[], lruOrder: [] as string[] }
    pool = touchKeepAliveSessionPool(pool, 'a', 3)
    pool = touchKeepAliveSessionPool(pool, 'b', 3)
    pool = touchKeepAliveSessionPool(pool, 'c', 3)
    expect(pool.mountedIds).toEqual(['a', 'b', 'c'])
    expect(pool.lruOrder).toEqual(['a', 'b', 'c'])

    // Revisiting 'a' updates lruOrder without reordering mountedIds
    pool = touchKeepAliveSessionPool(pool, 'a', 3)
    expect(pool.mountedIds).toEqual(['a', 'b', 'c'])
    expect(pool.lruOrder).toEqual(['b', 'c', 'a'])

    // Adding 'd' evicts 'b' (LRU), keeping 'a' and 'c'
    pool = touchKeepAliveSessionPool(pool, 'd', 3)
    expect(pool.mountedIds).toEqual(['a', 'c', 'd'])
    expect(pool.lruOrder).toEqual(['c', 'a', 'd'])

    // Deleting 'c' removes it from both arrays
    pool = removeFromKeepAliveSessionPool(pool, new Set(['c', 'nonexistent']))
    expect(pool.mountedIds).toEqual(['a', 'd'])
    expect(pool.lruOrder).toEqual(['a', 'd'])
  })

  it('compares session detail equivalence accurately for background revalidation bailout', () => {
    const base: AgentSessionDetail = {
      id: 's1',
      title: 'Chat',
      runtimeId: 'builtin',
      createdAt: 100,
      updatedAt: 200,
      pinned: false,
      messageCount: 2,
      approvals: [],
      messages: [
        { id: 'm1', role: 'user', content: 'hi', createdAt: 100 },
        { id: 'm2', role: 'assistant', content: 'hello', createdAt: 200 },
      ],
    }
    const clone: AgentSessionDetail = structuredClone(base)
    expect(isSessionDetailEquivalent(base, clone)).toBe(true)
    expect(isSessionDetailEquivalent(base, { ...clone, updatedAt: 201 })).toBe(false)
    expect(isSessionDetailEquivalent(base, { ...clone, unread: true })).toBe(false)
    expect(isSessionDetailEquivalent(base, { ...clone, tabLabel: 'Renamed' })).toBe(false)
    expect(
      isSessionDetailEquivalent(base, {
        ...clone,
        messages: [
          clone.messages[0],
          { ...clone.messages[1], content: 'hello world' },
        ],
      })
    ).toBe(false)
    expect(
      isSessionDetailEquivalent(base, {
        ...clone,
        messages: [...clone.messages, { id: 'm3', role: 'user', content: 'next', createdAt: 201 }],
      })
    ).toBe(false)
  })
})

describe('ConversationStream SSR scroll stability attributes', () => {
  it('omits content-visibility placeholders and emits data-conversation-entry-id on turn, summary, and error entries', async () => {
    const streamModPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const [{ ConversationStream }, { I18nProvider }] = await Promise.all([
      import(streamModPath) as Promise<{ ConversationStream: React.FC<Record<string, unknown>> }>,
      import(i18nModPath) as Promise<{
        I18nProvider: React.FC<{ locale: 'zh-CN' | 'en-US'; children?: React.ReactNode }>
      }>,
    ])
    const noop = () => undefined
    const messages: AgentSessionMessage[] = [
      {
        id: 'sum-1',
        role: 'assistant',
        kind: 'summary',
        content: 'Earlier summary',
        createdAt: 1000,
      },
      {
        id: 'u-1',
        role: 'user',
        content: 'First question',
        createdAt: 2000,
      },
      {
        id: 'a-1',
        role: 'assistant',
        content: 'First answer',
        createdAt: 3000,
      },
      {
        id: 'err-1',
        role: 'assistant',
        kind: 'error',
        content: 'Something failed',
        createdAt: 4000,
      },
    ]

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ConversationStream, {
          activeSessionId: 'tab-1',
          messagesSessionId: 'tab-1',
          messages,
          draft: null,
          starterPrompts: [],
          onSelectStarterPrompt: noop,
          errorBanner: null,
          onFallbackToBuiltin: noop,
        })
      )
    )

    expect(html).not.toContain('content-visibility')
    expect(html).not.toContain('contain-intrinsic-size')
    expect(html).toContain('data-conversation-entry-id="sum-1"')
    expect(html).toContain('data-conversation-entry-id="err-1"')
    expect((html.match(/data-conversation-entry-id="/g) ?? []).length).toBe(3)
  })

  it('tail-windows long histories to INITIAL_VISIBLE_ENTRIES and renders the load-earlier button', async () => {
    const streamModPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const [{ ConversationStream }, { I18nProvider }] = await Promise.all([
      import(streamModPath) as Promise<{ ConversationStream: React.FC<Record<string, unknown>> }>,
      import(i18nModPath) as Promise<{
        I18nProvider: React.FC<{ locale: 'zh-CN' | 'en-US'; children?: React.ReactNode }>
      }>,
    ])
    const noop = () => undefined
    const messages: AgentSessionMessage[] = []
    for (let i = 0; i < 25; i++) {
      messages.push(
        { id: `u-${i}`, role: 'user', content: `Prompt ${i}`, createdAt: i * 1000 + 1 },
        { id: `a-${i}`, role: 'assistant', content: `Reply ${i}`, createdAt: i * 1000 + 2 }
      )
    }

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ConversationStream, {
          activeSessionId: 'long-tab',
          messagesSessionId: 'long-tab',
          messages,
          draft: null,
          starterPrompts: [],
          onSelectStarterPrompt: noop,
          errorBanner: null,
          onFallbackToBuiltin: noop,
        })
      )
    )

    expect(html).toContain('data-conversation-load-earlier="true"')
    expect(html).toContain('剩余 9 条')
    expect((html.match(/data-conversation-entry-id="/g) ?? []).length).toBe(INITIAL_VISIBLE_ENTRIES)
  })

  it('projects slim session views, returns unchanged cursor fast-path, hydrates deferred tool details, and exposes read-only session access', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-session-view-'))
    try {
      const store = new AgentSessionStore(tmpDir)
      const created = await store.createSession({ title: 'Big Tool Session' })
      const bigOutput = 'X'.repeat(5000)
      const heavyCall = {
        id: 'tc-heavy',
        name: 'shell_exec',
        source: 'builtin' as const,
        risk: 'read' as const,
        kind: 'execute' as const,
        args: { command: 'echo hello', extra: 'Y'.repeat(3000) },
        status: 'ok' as const,
        result: bigOutput,
        detail: { type: 'shell' as const, command: 'echo hello', output: bigOutput },
        durationMs: 42,
      }
      const lightCall = {
        id: 'tc-light',
        name: 'get_time',
        source: 'builtin' as const,
        risk: 'read' as const,
        kind: 'other' as const,
        args: {},
        status: 'ok' as const,
        result: '12:00',
        durationMs: 5,
      }
      await store.appendMessage(created.id, { role: 'user', content: 'Run tools' })
      await store.appendMessage(created.id, {
        role: 'assistant',
        content: 'Done',
        toolCalls: [heavyCall, lightCall],
        blocks: [
          { kind: 'tool-call', toolCall: heavyCall },
          { kind: 'tool-call', toolCall: lightCall },
          { kind: 'text', id: 'tx-1', text: 'Done' },
        ],
      })
      await store.appendMessage(created.id, {
        role: 'tool',
        toolCallId: 'tc-heavy',
        toolName: 'shell_exec',
        content: bigOutput,
      })

      const raw = await store.getSessionReadOnly(created.id)
      expect(raw).not.toBeNull()
      // Same internal reference (no structuredClone)
      expect(await store.getSessionReadOnly(created.id)).toBe(raw)

      const projected = projectSessionDetailForUi(raw!)
      // role: 'tool' dropped, duplicate msg.toolCalls dropped when blocks exist
      expect(projected.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
      const assistant = projected.messages[1]
      expect(assistant.toolCalls).toBeUndefined()
      const blk0 = assistant.blocks?.[0]
      const blk1 = assistant.blocks?.[1]
      expect(blk0?.kind).toBe('tool-call')
      if (blk0?.kind === 'tool-call') {
        expect(blk0.toolCall.detailDeferred).toBe(true)
        expect(blk0.toolCall.detail).toBeUndefined()
        expect(blk0.toolCall.result).toBeUndefined()
        expect(blk0.toolCall.args).toEqual({})
        expect(blk0.toolCall.kind).toBe('execute')
        expect(blk0.toolCall.summary).toContain('echo hello')
      }
      if (blk1?.kind === 'tool-call') {
        expect(blk1.toolCall.detailDeferred).toBeUndefined()
        expect(blk1.toolCall.result).toBe('12:00')
      }

      // First getSessionView returns slim detail + cursor
      const firstView = await store.getSessionView(created.id)
      expect(firstView?.unchanged).toBe(false)
      expect(firstView?.detail?.messages).toHaveLength(2)
      expect(sessionViewCursorsMatch(firstView!.cursor, buildSessionViewCursor(raw!))).toBe(true)

      // Matching cursor returns unchanged fast-path with no detail payload
      const secondView = await store.getSessionView(created.id, { cursor: firstView!.cursor })
      expect(secondView?.unchanged).toBe(true)
      expect(secondView?.detail).toBeUndefined()

      // On-demand hydration returns full args/result/detail for that single tool call
      const hydrated = await store.getToolCallDetail(created.id, 'tc-heavy')
      expect(hydrated?.id).toBe('tc-heavy')
      expect(hydrated?.result).toBe(bigOutput)
      expect(hydrated?.detail?.type).toBe('shell')
      expect((hydrated?.args as { command?: string })?.command).toBe('echo hello')
      expect(await store.getToolCallDetail(created.id, 'missing-tc')).toBeNull()

      // SSR renders deferred tool call cleanly with its preserved summary
      const streamModPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
      const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
      const [{ ConversationStream }, { I18nProvider }] = await Promise.all([
        import(streamModPath) as Promise<{ ConversationStream: React.FC<Record<string, unknown>> }>,
        import(i18nModPath) as Promise<{
          I18nProvider: React.FC<{ locale: 'zh-CN' | 'en-US'; children?: React.ReactNode }>
        }>,
      ])
      const noop = () => undefined
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { locale: 'zh-CN' },
          React.createElement(ConversationStream, {
            activeSessionId: created.id,
            messagesSessionId: created.id,
            messages: firstView!.detail!.messages,
            initialExpandedIds: [firstView!.detail!.messages[0].id],
            draft: null,
            starterPrompts: [],
            onSelectStarterPrompt: noop,
            errorBanner: null,
            onFallbackToBuiltin: noop,
          })
        )
      )
      expect(html).toContain('echo hello')
      expect(html).toContain('42ms')
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })
})
