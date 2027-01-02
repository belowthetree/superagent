import fsp from 'node:fs/promises'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SEARCH_ROUTER_ID, type AgentSessionMeta, type AgentWorkspace } from '@superagent/shared'
import {
  CLOSED_SESSION_SWITCHER,
  buildRecentSwitchableSessions,
  getSelectedSwitcherSessionId,
  isAddAgentTabShortcutEvent,
  isCtrlTabEvent,
  isNewSessionShortcutEvent,
  moveSessionSwitcherIndex,
  openOrStepSessionSwitcher,
} from '../packages/builtin-plugins/src/plugin-agent/session-switcher'

function makeSession(overrides: Partial<AgentSessionMeta> & { id: string }): AgentSessionMeta {
  const { id, ...rest } = overrides
  return {
    id,
    title: `Session ${id}`,
    pinned: false,
    runtimeId: 'builtin',
    createdAt: 1000,
    updatedAt: 1000,
    messageCount: 1,
    ...rest,
  }
}

describe('Ctrl+Tab recent session switcher', () => {
  it('orders switchable sessions by recent conversation, ignores pinned, puts active first, and filters archived/background routers', () => {
    const now = 10_000
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 'pinned-old', pinned: true, updatedAt: now - 5000 }),
      makeSession({ id: 'active', updatedAt: now - 4000 }),
      makeSession({ id: 'newer', updatedAt: now - 1000 }),
      makeSession({ id: 'visited-mid', updatedAt: now - 3000 }),
      makeSession({ id: 'archived-newest', archived: true, updatedAt: now }),
      makeSession({
        id: 'router-primary',
        sessionKind: 'router',
        routerId: DEFAULT_SEARCH_ROUTER_ID,
        updatedAt: now - 2000,
      }),
      makeSession({
        id: 'router-bg',
        sessionKind: 'router',
        routerId: 'other-router',
        updatedAt: now - 500,
      }),
    ]
    const visitTimes = new Map<string, number>([
      ['visited-mid', now - 200],
    ])

    const ordered = buildRecentSwitchableSessions({
      sessions,
      activeSessionId: 'active',
      visitTimes,
    })

    expect(ordered.map((s) => s.id)).toEqual([
      'active',
      'visited-mid',
      'newer',
      'router-primary',
      'pinned-old',
    ])

    // Explicit primarySearchRouterSessionId selects that router over default
    const withExplicitRouter = buildRecentSwitchableSessions({
      sessions,
      activeSessionId: 'router-bg',
      primarySearchRouterSessionId: 'router-primary',
      visitTimes,
    })
    expect(withExplicitRouter[0]?.id).toBe('router-bg')
    expect(withExplicitRouter.some((s) => s.id === 'router-primary')).toBe(true)

    // Background update newer than previous visit moves session ahead of older visit
    const updatedTimes = new Map<string, number>([
      ['pinned-old', now - 3000],
    ])
    const bgNewer = buildRecentSwitchableSessions({
      sessions: [
        makeSession({ id: 'active', updatedAt: now - 4000 }),
        makeSession({ id: 'pinned-old', pinned: true, updatedAt: now - 3000 }),
        makeSession({ id: 'bg-updated', updatedAt: now - 100 }),
      ],
      activeSessionId: 'active',
      visitTimes: updatedTimes,
    })
    expect(bgNewer.map((s) => s.id)).toEqual(['active', 'bg-updated', 'pinned-old'])
  })

  it('handles open/step/wrap/empty/single state transitions and isCtrlTabEvent modifier guards', () => {
    // Empty stays closed
    expect(
      openOrStepSessionSwitcher(CLOSED_SESSION_SWITCHER, {
        orderedSessionIds: [],
        activeSessionId: null,
        direction: 'next',
      })
    ).toEqual(CLOSED_SESSION_SWITCHER)

    // Single opens on index 0
    const single = openOrStepSessionSwitcher(CLOSED_SESSION_SWITCHER, {
      orderedSessionIds: ['only'],
      activeSessionId: 'only',
      direction: 'next',
    })
    expect(single).toEqual({ open: true, sessionIds: ['only'], selectedIndex: 0 })
    expect(getSelectedSwitcherSessionId(single)).toBe('only')

    // Null/missing active starts on index 0 for next, last for prev
    expect(
      openOrStepSessionSwitcher(CLOSED_SESSION_SWITCHER, {
        orderedSessionIds: ['a', 'b', 'c'],
        activeSessionId: null,
        direction: 'next',
      }).selectedIndex
    ).toBe(0)
    expect(
      openOrStepSessionSwitcher(CLOSED_SESSION_SWITCHER, {
        orderedSessionIds: ['a', 'b', 'c'],
        activeSessionId: null,
        direction: 'prev',
      }).selectedIndex
    ).toBe(2)

    // Active at index 0: Ctrl+Tab -> index 1, repeated steps wrap around frozen snapshot
    let st = openOrStepSessionSwitcher(CLOSED_SESSION_SWITCHER, {
      orderedSessionIds: ['a', 'b', 'c'],
      activeSessionId: 'a',
      direction: 'next',
    })
    expect(st.selectedIndex).toBe(1)
    st = openOrStepSessionSwitcher(st, {
      orderedSessionIds: ['x', 'y', 'z'],
      activeSessionId: 'x',
      direction: 'next',
    })
    expect(st.sessionIds).toEqual(['a', 'b', 'c'])
    expect(st.selectedIndex).toBe(2)
    st = openOrStepSessionSwitcher(st, {
      orderedSessionIds: ['a', 'b', 'c'],
      activeSessionId: 'a',
      direction: 'next',
    })
    expect(st.selectedIndex).toBe(0)

    // Active at index 0: Ctrl+Shift+Tab -> wraps to last item
    const prevOpen = openOrStepSessionSwitcher(CLOSED_SESSION_SWITCHER, {
      orderedSessionIds: ['a', 'b', 'c'],
      activeSessionId: 'a',
      direction: 'prev',
    })
    expect(prevOpen.selectedIndex).toBe(2)

    // moveSessionSwitcherIndex
    expect(moveSessionSwitcherIndex(prevOpen, 'first').selectedIndex).toBe(0)
    expect(moveSessionSwitcherIndex(prevOpen, 'last').selectedIndex).toBe(2)
    expect(moveSessionSwitcherIndex(prevOpen, 'next').selectedIndex).toBe(0)
    expect(moveSessionSwitcherIndex(prevOpen, 'prev').selectedIndex).toBe(1)
    expect(moveSessionSwitcherIndex(prevOpen, 99).selectedIndex).toBe(2)
    expect(moveSessionSwitcherIndex(CLOSED_SESSION_SWITCHER, 'next')).toBe(CLOSED_SESSION_SWITCHER)
    expect(getSelectedSwitcherSessionId(CLOSED_SESSION_SWITCHER)).toBeNull()

    // isCtrlTabEvent guards
    expect(isCtrlTabEvent({ key: 'Tab', ctrlKey: true, altKey: false, metaKey: false })).toBe(true)
    expect(isCtrlTabEvent({ key: 'Tab', ctrlKey: true, altKey: false, metaKey: false, isComposing: false })).toBe(true)
    expect(isCtrlTabEvent({ key: 'Tab', ctrlKey: true, altKey: true, metaKey: false })).toBe(false)
    expect(isCtrlTabEvent({ key: 'Tab', ctrlKey: true, altKey: false, metaKey: true })).toBe(false)
    expect(isCtrlTabEvent({ key: 'Tab', ctrlKey: false, altKey: false, metaKey: false })).toBe(false)
    expect(isCtrlTabEvent({ key: 'Tab', ctrlKey: true, altKey: false, metaKey: false, isComposing: true })).toBe(false)
  })

  it('renders SessionSwitcherModal SSR with ordered items, active chip, workspace chip, and shortcut hints', async () => {
    const modalPath: string = '../packages/builtin-plugins/src/plugin-agent/SessionSwitcherModal'
    const { SessionSwitcherModal } = (await import(modalPath)) as {
      SessionSwitcherModal: React.FC<{
        sessions: AgentSessionMeta[]
        selectedIndex: number
        activeSessionId: string | null
        workspacesById: ReadonlyMap<string, AgentWorkspace>
        runningSessionIds: ReadonlySet<string>
        pendingApprovalSessionIds: ReadonlySet<string>
        onHover: (index: number) => void
        onSelect: (sessionId: string) => void
        onCancel: () => void
      }>
    }
    const now = Date.now()
    const ws: AgentWorkspace = {
      id: 'ws-1',
      name: 'SuperAgent',
      color: '#0a84ff',
      createdAt: now - 10_000,
      updatedAt: now - 1000,
    }
    const sessions: AgentSessionMeta[] = [
      makeSession({ id: 's1', title: '当前对话', workspaceId: 'ws-1', updatedAt: now - 1000 }),
      makeSession({
        id: 's2',
        title: '上一个对话',
        lastPreview: '继续优化快捷键体验',
        updatedAt: now - 60_000,
      }),
    ]
    const html = renderToStaticMarkup(
      React.createElement(SessionSwitcherModal, {
        sessions,
        selectedIndex: 1,
        activeSessionId: 's1',
        workspacesById: new Map([[ws.id, ws]]),
        runningSessionIds: new Set(['s2']),
        pendingApprovalSessionIds: new Set<string>(),
        onHover: () => undefined,
        onSelect: () => undefined,
        onCancel: () => undefined,
      })
    )

    expect(html).toContain('切换会话')
    expect(html).toContain('按最近对话排序')
    expect(html).toContain('当前')
    expect(html).toContain('SuperAgent')
    expect(html).toContain('继续优化快捷键体验')
    expect(html).toContain('Ctrl+Tab 下一个 · Ctrl+Shift+Tab 上一个 · 松开 Ctrl / Enter 切换 · Esc 取消')
    expect(html.indexOf('当前对话')).toBeLessThan(html.indexOf('上一个对话'))
    expect(html).toContain('data-session-id="s1" data-selected="false"')
    expect(html).toContain('data-session-id="s2" data-selected="true"')

    const unreadHtml = renderToStaticMarkup(
      React.createElement(SessionSwitcherModal, {
        sessions: [
          makeSession({ id: 's-unread', title: '后台已完成', unread: true, updatedAt: now - 500 }),
        ],
        selectedIndex: 0,
        activeSessionId: null,
        workspacesById: new Map(),
        runningSessionIds: new Set<string>(),
        pendingApprovalSessionIds: new Set<string>(),
        onHover: () => undefined,
        onSelect: () => undefined,
        onCancel: () => undefined,
      })
    )
    expect(unreadHtml).toContain('data-unread-dot="true"')
    expect(unreadHtml).toContain('background:var(--desk-success)')
  })

  it('passes active={!isPeek && !isRetractingOverlay && !isRouterViewer} to AgentPanel in AgentHomeShell', async () => {
    const src = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/AgentHomeShell.tsx'),
      'utf8'
    )
    expect(src).toContain('active={!isPeek && !isRetractingOverlay && !isRouterViewer}')
  })

  it('matches Ctrl+N and Ctrl+Shift+A shortcut guards and wires them in AgentPanel and SessionAgentTabBar', async () => {
    // Ctrl+N
    expect(isNewSessionShortcutEvent({ key: 'n', ctrlKey: true, altKey: false, metaKey: false })).toBe(true)
    expect(isNewSessionShortcutEvent({ key: 'N', ctrlKey: true, altKey: false, metaKey: false, shiftKey: false })).toBe(true)
    expect(isNewSessionShortcutEvent({ key: 'Process', code: 'KeyN', ctrlKey: true, altKey: false, metaKey: false })).toBe(true)
    expect(isNewSessionShortcutEvent({ key: 'n', ctrlKey: true, altKey: false, metaKey: false, shiftKey: true })).toBe(false)
    expect(isNewSessionShortcutEvent({ key: 'n', ctrlKey: true, altKey: true, metaKey: false })).toBe(false)
    expect(isNewSessionShortcutEvent({ key: 'n', ctrlKey: true, altKey: false, metaKey: true })).toBe(false)
    expect(isNewSessionShortcutEvent({ key: 'n', ctrlKey: false, altKey: false, metaKey: false })).toBe(false)
    expect(isNewSessionShortcutEvent({ key: 'n', ctrlKey: true, altKey: false, metaKey: false, isComposing: true })).toBe(false)

    // Ctrl+Shift+A
    expect(isAddAgentTabShortcutEvent({ key: 'a', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })).toBe(true)
    expect(isAddAgentTabShortcutEvent({ key: 'A', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })).toBe(true)
    expect(isAddAgentTabShortcutEvent({ key: 'Process', code: 'KeyA', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })).toBe(true)
    expect(isAddAgentTabShortcutEvent({ key: 'a', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false })).toBe(false)
    expect(isAddAgentTabShortcutEvent({ key: 'a', ctrlKey: true, shiftKey: true, altKey: true, metaKey: false })).toBe(false)
    expect(isAddAgentTabShortcutEvent({ key: 'a', ctrlKey: true, shiftKey: true, altKey: false, metaKey: true })).toBe(false)
    expect(isAddAgentTabShortcutEvent({ key: 'a', ctrlKey: false, shiftKey: true, altKey: false, metaKey: false })).toBe(false)
    expect(isAddAgentTabShortcutEvent({ key: 'a', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, isComposing: true })).toBe(false)

    const panelSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'),
      'utf8'
    )
    expect(panelSrc).toContain('isAddAgentTabShortcutEvent(e)')
    expect(panelSrc).toContain('isNewSessionShortcutEvent(e)')
    expect(panelSrc).toContain('resolveDefaultNewSessionWorkspaceId(')
    expect(panelSrc).toContain('Ctrl+N 新建会话')
    expect(panelSrc).toContain('Ctrl+Shift+A 新建页签')

    const tabBarSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/SessionAgentTabBar.tsx'),
      'utf8'
    )
    expect(tabBarSrc).toContain('添加 Agent 页签 (Ctrl+Shift+A)')
    expect(tabBarSrc).toContain('Add Agent Tab (Ctrl+Shift+A)')
  })
})
