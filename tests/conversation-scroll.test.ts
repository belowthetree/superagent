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
  projectSessionDetailSliceForUi,
  sessionViewCursorsMatch,
} from '../packages/builtin-plugins/src/plugin-agent/session-store'
import {
  buildConversationTurns,
  computeConversationEntryRanges,
} from '../packages/builtin-plugins/src/plugin-agent/conversation-model'
import {
  BUTTON_LOAD_PEEK_MAX_PX,
  CONVERSATION_BOTTOM_THRESHOLD_PX,
  INITIAL_VISIBLE_ENTRIES,
  LOAD_EARLIER_BATCH_SIZE,
  PREPEND_TRIGGER_TOP_PX,
  captureSessionScrollSnapshot,
  computeExpandedVisibleStartIndex,
  computeInitialVisibleStartIndex,
  computePostPrependScrollTop,
  computeRestoredScrollTop,
  isNearBottom,
  isSessionDetailEquivalent,
  mergeSessionViewWithCachedOlder,
  prependOlderMessagesToSession,
  removeFromKeepAliveSessionPool,
  saveSessionScrollSnapshot,
  shouldIgnoreProgrammaticScrollEvent,
  shouldTriggerScrollPrepend,
  shouldTriggerWheelPrepend,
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
    const shortEntries = Array.from({ length: INITIAL_VISIBLE_ENTRIES }, (_, i) => ({ id: `e${i}` }))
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

    expect(INITIAL_VISIBLE_ENTRIES).toBe(6)
    expect(LOAD_EARLIER_BATCH_SIZE).toBe(10)
    expect(computeExpandedVisibleStartIndex(8, 10)).toBe(0)
    expect(computeExpandedVisibleStartIndex(25, 10)).toBe(15)
  })

  it('evaluates scroll/wheel prepend triggers and post-prepend anchor or button peek scrollTop', () => {
    expect(
      shouldTriggerScrollPrepend({
        hasEarlier: true,
        isLoadingOrPrepending: false,
        isRestoring: false,
        scrollTop: PREPEND_TRIGGER_TOP_PX,
        prevScrollTop: PREPEND_TRIGGER_TOP_PX + 20,
      })
    ).toBe(true)
    // Scrolling downward inside the top band must not trigger prepend
    expect(
      shouldTriggerScrollPrepend({
        hasEarlier: true,
        isLoadingOrPrepending: false,
        isRestoring: false,
        scrollTop: 80,
        prevScrollTop: 40,
      })
    ).toBe(false)
    expect(
      shouldTriggerScrollPrepend({
        hasEarlier: true,
        isLoadingOrPrepending: false,
        isRestoring: true,
        scrollTop: 20,
        prevScrollTop: 100,
      })
    ).toBe(false)

    // Wheel-up at top triggers even when content doesn't overflow (scrollTop === 0)
    expect(
      shouldTriggerWheelPrepend({
        hasEarlier: true,
        isLoadingOrPrepending: false,
        deltaY: -60,
        scrollTop: 0,
      })
    ).toBe(true)
    expect(
      shouldTriggerWheelPrepend({
        hasEarlier: true,
        isLoadingOrPrepending: false,
        deltaY: 60,
        scrollTop: 0,
      })
    ).toBe(false)
    expect(
      shouldTriggerWheelPrepend({
        hasEarlier: true,
        isLoadingOrPrepending: true,
        deltaY: -60,
        scrollTop: 0,
      })
    ).toBe(false)
    expect(
      shouldTriggerWheelPrepend({
        hasEarlier: true,
        isLoadingOrPrepending: false,
        deltaY: -60,
        scrollTop: 12,
      })
    ).toBe(false)

    // Scroll/wheel keeps anchor strictly pinned
    expect(
      computePostPrependScrollTop({
        prevScrollTop: 20,
        prevScrollHeight: 800,
        nextScrollHeight: 1600,
        clientHeight: 600,
        prevAnchorOffsetPx: 12,
        nextAnchorOffsetPx: 812,
        source: 'scroll',
      })
    ).toBe(820)
    expect(
      computePostPrependScrollTop({
        prevScrollTop: 0,
        prevScrollHeight: 500,
        nextScrollHeight: 1300,
        clientHeight: 600,
        source: 'wheel',
      })
    ).toBe(700)

    // Button click reveals a small peek of newly loaded older content above
    const peeked = computePostPrependScrollTop({
      prevScrollTop: 0,
      prevScrollHeight: 800,
      nextScrollHeight: 1600,
      clientHeight: 600,
      prevAnchorOffsetPx: 0,
      nextAnchorOffsetPx: 800,
      source: 'button',
    })
    expect(peeked).toBe(800 - Math.min(BUTTON_LOAD_PEEK_MAX_PX, Math.round(600 * 0.25)))

    // Regression: when Chromium scroll anchoring already shifted currentScrollTop downward
    // during layout flush so nextAnchorOffsetPx === prevAnchorOffsetPx, stay at 800 (not 0)
    expect(
      computePostPrependScrollTop({
        prevScrollTop: 0,
        currentScrollTop: 800,
        prevScrollHeight: 800,
        nextScrollHeight: 1600,
        clientHeight: 600,
        prevAnchorOffsetPx: 48,
        nextAnchorOffsetPx: 48,
        source: 'scroll',
      })
    ).toBe(800)
    expect(
      computePostPrependScrollTop({
        prevScrollTop: 0,
        currentScrollTop: 800,
        prevScrollHeight: 800,
        nextScrollHeight: 1600,
        clientHeight: 600,
        prevAnchorOffsetPx: 48,
        nextAnchorOffsetPx: 48,
        source: 'wheel',
      })
    ).toBe(800)
    expect(
      computePostPrependScrollTop({
        prevScrollTop: 0,
        currentScrollTop: 800,
        prevScrollHeight: 800,
        nextScrollHeight: 1600,
        clientHeight: 600,
        prevAnchorOffsetPx: 48,
        nextAnchorOffsetPx: 48,
        source: 'button',
      })
    ).toBe(800 - Math.min(BUTTON_LOAD_PEEK_MAX_PX, Math.round(600 * 0.25)))
  })

  it('merges host-sliced refreshes with cached older history and handles rewind/disjoint states', () => {
    const mkMsg = (id: string, role: 'user' | 'assistant', content: string, ts: number): AgentSessionMessage => ({
      id,
      role,
      content,
      createdAt: ts,
    })
    const mkDetail = (messages: AgentSessionMessage[]): AgentSessionDetail => ({
      id: 's1',
      title: 'Chat',
      runtimeId: 'builtin',
      createdAt: 1,
      updatedAt: 99,
      pinned: false,
      messageCount: messages.length,
      approvals: [],
      messages,
    })

    const cached = mkDetail([
      mkMsg('u1', 'user', '1', 1),
      mkMsg('a1', 'assistant', 'r1', 2),
      mkMsg('u2', 'user', '2', 3),
      mkMsg('a2', 'assistant', 'r2', 4),
      mkMsg('u3', 'user', '3', 5),
      mkMsg('a3', 'assistant', 'r3', 6),
    ])

    // New turn appended while older turns were cached locally
    const incomingNew = mkDetail([
      mkMsg('u3', 'user', '3', 5),
      mkMsg('a3', 'assistant', 'r3', 6),
      mkMsg('u4', 'user', '4', 7),
      mkMsg('a4', 'assistant', 'r4', 8),
    ])
    const mergedNew = mergeSessionViewWithCachedOlder({
      cachedDetail: cached,
      cachedPagination: {
        totalEntryCount: 4,
        loadedEntryCount: 3,
        olderEntryCount: 1,
        hasOlder: true,
        oldestMessageId: 'u1',
      },
      incomingDetail: incomingNew,
      incomingPagination: {
        totalEntryCount: 5,
        loadedEntryCount: 2,
        olderEntryCount: 3,
        hasOlder: true,
        oldestMessageId: 'u3',
      },
    })
    expect(mergedNew.detail.messages.map((m) => m.id)).toEqual([
      'u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4', 'a4',
    ])
    expect(mergedNew.pagination).toEqual({
      totalEntryCount: 5,
      loadedEntryCount: 4,
      olderEntryCount: 1,
      hasOlder: true,
      oldestMessageId: 'u1',
    })

    // Rewind inside window preserves prefix when overlap still exists
    const incomingRewind = mkDetail([
      mkMsg('u3', 'user', '3-edited', 5),
    ])
    const mergedRewind = mergeSessionViewWithCachedOlder({
      cachedDetail: cached,
      incomingDetail: incomingRewind,
      incomingPagination: {
        totalEntryCount: 4,
        loadedEntryCount: 1,
        olderEntryCount: 3,
        hasOlder: true,
        oldestMessageId: 'u3',
      },
    })
    expect(mergedRewind.detail.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2', 'u3'])
    expect(mergedRewind.pagination?.olderEntryCount).toBe(1)

    // Rewind past window (disjoint) resets to incoming slice
    const incomingDisjoint = mkDetail([mkMsg('u99', 'user', 'new', 99)])
    const mergedDisjoint = mergeSessionViewWithCachedOlder({
      cachedDetail: cached,
      incomingDetail: incomingDisjoint,
      incomingPagination: {
        totalEntryCount: 10,
        loadedEntryCount: 1,
        olderEntryCount: 9,
        hasOlder: true,
        oldestMessageId: 'u99',
      },
    })
    expect(mergedDisjoint.detail.messages.map((m) => m.id)).toEqual(['u99'])
    expect(mergedDisjoint.pagination?.olderEntryCount).toBe(9)

    // Prepending older page deduplicates overlap and updates pagination
    const prepended = prependOlderMessagesToSession(incomingNew, {
      messages: [
        mkMsg('u2', 'user', '2', 3),
        mkMsg('a2', 'assistant', 'r2', 4),
        mkMsg('u3', 'user', '3', 5),
      ],
      loadedEntryCount: 1,
      olderEntryCount: 1,
      hasOlder: true,
      oldestMessageId: 'u2',
      totalEntryCount: 5,
    })
    expect(prepended.detail.messages.map((m) => m.id)).toEqual(['u2', 'a2', 'u3', 'a3', 'u4', 'a4'])
    expect(prepended.pagination).toEqual({
      totalEntryCount: 5,
      loadedEntryCount: 4,
      olderEntryCount: 1,
      hasOlder: true,
      oldestMessageId: 'u2',
    })
  })

  it('computes conversation entry ranges matching buildConversationTurns 1:1', () => {
    const messages: AgentSessionMessage[] = [
      { id: 'sum-1', role: 'system', kind: 'summary', content: 'Summary', createdAt: 1 },
      { id: 'sys-1', role: 'system', content: 'System hidden', createdAt: 2 },
      { id: 'u-1', role: 'user', content: 'Q1', createdAt: 3 },
      { id: 'a-1a', role: 'assistant', content: 'Step 1', createdAt: 4 },
      { id: 't-1', role: 'tool', toolCallId: 'tc1', content: 'tool out', createdAt: 5 },
      { id: 'a-1b', role: 'assistant', content: 'Final 1', createdAt: 6 },
      { id: 'err-1', role: 'assistant', kind: 'error', content: 'Boom', createdAt: 7 },
      { id: 'a-orphan', role: 'assistant', content: 'Orphan reply', createdAt: 8 },
    ]
    const ranges = computeConversationEntryRanges(messages)
    const turns = buildConversationTurns(messages)
    expect(ranges.map((r) => r.id)).toEqual(turns.map((t) => t.id))
    expect(ranges).toEqual([
      { id: 'sum-1', messageIndices: [0] },
      { id: 'u-1', messageIndices: [2, 3, 5] },
      { id: 'err-1', messageIndices: [6] },
      { id: 'a-orphan', messageIndices: [7] },
    ])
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
    expect(html).toContain('overflow-anchor:none')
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
    expect(html).toContain('加载更多（还有 19 条）')
    expect((html.match(/data-conversation-entry-id="/g) ?? []).length).toBe(INITIAL_VISIBLE_ENTRIES)

    // Remote pagination states: idle with count, idle without count, and loading spinner
    const remoteHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ConversationStream, {
          activeSessionId: 'remote-tab',
          messagesSessionId: 'remote-tab',
          messages: messages.slice(-4),
          hasOlderMessages: true,
          olderEntryCount: 12,
          loadingOlderMessages: false,
          draft: null,
          starterPrompts: [],
          onSelectStarterPrompt: noop,
          errorBanner: null,
          onFallbackToBuiltin: noop,
        })
      )
    )
    expect(remoteHtml).toContain('data-conversation-load-earlier="true"')
    expect(remoteHtml).toContain('加载更多（还有 12 条）')

    const remoteLoadingHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ConversationStream, {
          activeSessionId: 'remote-tab',
          messagesSessionId: 'remote-tab',
          messages: messages.slice(-4),
          hasOlderMessages: true,
          olderEntryCount: 12,
          loadingOlderMessages: true,
          draft: null,
          starterPrompts: [],
          onSelectStarterPrompt: noop,
          errorBanner: null,
          onFallbackToBuiltin: noop,
        })
      )
    )
    expect(remoteLoadingHtml).toContain('正在加载更多…')
    expect(remoteLoadingHtml).toContain('disabled=""')
  })

  it('slices getSessionView by clean entry boundaries, preserves summary checkpoints, and paginates backward via getSessionOlderMessages', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-session-slice-'))
    try {
      const store = new AgentSessionStore(tmpDir)
      const created = await store.createSession({ title: 'Long Session' })
      await store.appendMessage(created.id, {
        role: 'system',
        kind: 'summary',
        content: 'Checkpoint summary',
      })
      for (let i = 0; i < 12; i += 1) {
        await store.appendMessage(created.id, { role: 'user', content: `Prompt ${i}` })
        await store.appendMessage(created.id, { role: 'assistant', content: `Reply ${i}` })
        if (i % 3 === 0) {
          await store.appendMessage(created.id, {
            role: 'tool',
            toolCallId: `tc-${i}`,
            toolName: 'read_file',
            content: 'raw tool payload',
          })
        }
      }

      const raw = await store.getSessionReadOnly(created.id)
      const fullSlice = projectSessionDetailSliceForUi(raw!)
      // Summary checkpoint preserved while raw role: 'tool' messages dropped
      expect(fullSlice.detail.messages.some((m) => m.kind === 'summary')).toBe(true)
      expect(fullSlice.detail.messages.some((m) => m.role === 'tool')).toBe(false)
      expect(fullSlice.pagination.totalEntryCount).toBe(13)

      // Initial view returns only the latest 6 entries
      const view = await store.getSessionView(created.id, { limitEntries: 6 })
      expect(view?.unchanged).toBe(false)
      expect(view?.pagination).toEqual({
        totalEntryCount: 13,
        loadedEntryCount: 6,
        olderEntryCount: 7,
        hasOlder: true,
        oldestMessageId: view!.detail!.messages[0].id,
      })
      expect(buildConversationTurns(view!.detail!.messages)).toHaveLength(6)

      // Anchor view expands start index to include slightly before anchorEntryId
      const targetAnchorId = computeConversationEntryRanges(raw!.messages)[3].id
      const anchorView = await store.getSessionView(created.id, {
        limitEntries: 6,
        anchorEntryId: targetAnchorId,
      })
      expect(anchorView?.pagination?.olderEntryCount).toBe(1)

      // Walk backward using getSessionOlderMessages with zero overlap/gaps
      let collected = [...view!.detail!.messages]
      let cursorBefore = view!.pagination!.oldestMessageId!
      const p1 = await store.getSessionOlderMessages(created.id, {
        beforeMessageId: cursorBefore,
        limitEntries: 5,
      })
      expect(p1?.loadedEntryCount).toBe(5)
      expect(p1?.olderEntryCount).toBe(2)
      expect(p1?.hasOlder).toBe(true)
      collected = [...p1!.messages, ...collected]
      cursorBefore = p1!.oldestMessageId!

      const p2 = await store.getSessionOlderMessages(created.id, {
        beforeMessageId: cursorBefore,
        limitEntries: 5,
      })
      expect(p2?.loadedEntryCount).toBe(2)
      expect(p2?.olderEntryCount).toBe(0)
      expect(p2?.hasOlder).toBe(false)
      collected = [...p2!.messages, ...collected]

      expect(collected.map((m) => m.id)).toEqual(fullSlice.detail.messages.map((m) => m.id))
      expect(collected[0].kind).toBe('summary')

      // Missing beforeMessageId returns empty graceful result
      const missing = await store.getSessionOlderMessages(created.id, {
        beforeMessageId: 'nonexistent-msg',
        limitEntries: 5,
      })
      expect(missing).toEqual({
        messages: [],
        loadedEntryCount: 0,
        olderEntryCount: 0,
        hasOlder: false,
        oldestMessageId: null,
        totalEntryCount: 13,
      })
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
    }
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
