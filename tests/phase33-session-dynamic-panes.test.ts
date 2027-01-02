import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
  type LlmServiceContract,
} from '@superagent/host-kernel'
import {
  AgentRouterService,
  AgentService,
  EVENT_BUDGET_BYTES,
  PaneEventCoalescer,
  RemoteBridgeService,
  SessionPaneStore,
  TimelineProjector,
  trimPaneDetailForRemote,
  trimPaneEventForRemote,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import { dispatchRemoteRpc } from '../packages/builtin-plugins/src/plugin-remote-bridge/acl'
import {
  InMemoryRemoteStorage,
  RemoteClient,
  TimelineStore,
  normalizeTimelineSessionState,
} from '@superagent/remote-client'
import { resolveMobileBackAction } from '../packages/mobile-app/src/lib/native-bridge'
import {
  AGENT_TOOL_GROUP_IDS,
  DEFAULT_SEARCH_ROUTER_ID,
  DEFAULT_SEARCH_ROUTER_TOOL_POLICY,
  MAX_OPEN_PANES_PER_SESSION,
  MAX_OPEN_PANES_UNTRUSTED,
  MAX_PANE_IMAGE_SNAPSHOT_THRESHOLD_BYTES,
  MAX_PANE_MERMAID_CHARS,
  MAX_PANE_TEXT_BYTES,
  MAX_RECENTLY_CLOSED_PANES,
  PANE_EVENT_COALESCE_MS,
  PANE_REMOTE_ASSET_MAX_DATA_URL_BYTES,
  PANE_REMOTE_BUDGET_BYTES,
  REMOTE_PERMISSION_PRESETS,
  THEME_PRESETS,
  buildDeterministicFilePaneId,
  buildSplitDiffRows,
  buildUnifiedDiffFromBeforeAfter,
  canUseDualPaneSplit,
  clampPaneWidthPx,
  extractMarkdownOutline,
  isSafeGitRef,
  parseChatFileLinkTarget,
  parseInlineCodeFileTarget,
  parseMarkdownFrontmatter,
  parseMultiFileUnifiedDiff,
  resolveLowlightLanguageName,
  resolvePaneLayoutMode,
  resolveRelativeWorkspacePath,
  splitHastToLineTokens,
  splitHighlightTokensForSearch,
  splitTextWithFileRefs,
  stripExternalHttpImagesFromMarkdown,
  stripInlineMarkdownFormatting,
  type AgentPaneEvent,
  type LlmChatStreamRequest,
  type LlmChatStreamResult,
  type LlmProviderConfig,
  type LlmStreamCallbacks,
} from '@superagent/shared'
import { AcpRuntimeAdapter } from '../packages/builtin-plugins/src/plugin-agent/acp-runtime'

interface SvgDomNodeLike {
  nodeType: number
  nodeName: string
  nodeValue: string | null
  childNodes: ArrayLike<SvgDomNodeLike>
  attributes?: ArrayLike<{ name: string; value: string }>
}

async function loadPaneUiModules() {
  const i18nPath: string = '../packages/builtin-plugins/src/i18n.tsx'
  const mermaidPath: string = '../packages/builtin-plugins/src/plugin-agent/panes/MermaidBlockView.tsx'
  const mdPanePath: string = '../packages/builtin-plugins/src/plugin-agent/panes/MarkdownPaneView.tsx'
  const diffPanePath: string = '../packages/builtin-plugins/src/plugin-agent/panes/DiffCodePaneView.tsx'
  const structPanePath: string = '../packages/builtin-plugins/src/plugin-agent/panes/StructuredPaneView.tsx'
  const wsPanePath: string = '../packages/builtin-plugins/src/plugin-agent/panes/SessionPaneWorkspace.tsx'
  const [i18n, mermaidMod, mdPane, diffPane, structPane, wsPane] = await Promise.all([
    import(i18nPath),
    import(mermaidPath),
    import(mdPanePath),
    import(diffPanePath),
    import(structPanePath),
    import(wsPanePath),
  ])
  return {
    I18nProvider: i18n.I18nProvider as React.FC<{ locale: string; children?: React.ReactNode }>,
    MermaidBlockView: mermaidMod.MermaidBlockView as React.FC<{
      code: string
      unclosed?: boolean
      untrusted?: boolean
      onOpenInPane?: () => void
    }>,
    buildMermaidThemeConfig: mermaidMod.buildMermaidThemeConfig as (presetId?: 'flat-light' | 'flat-dark') => {
      presetId: string
      darkMode: boolean
      themeVariables: Record<string, unknown>
    },
    sanitizeMermaidSvgToReact: mermaidMod.sanitizeMermaidSvgToReact as (
      svg: string,
      parser?: { parseFromString: (input: string, mime: string) => { documentElement: SvgDomNodeLike | null } }
    ) => React.ReactElement | null,
    MarkdownPaneView: mdPane.MarkdownPaneView as React.FC<{ pane: unknown }>,
    buildUntrustedMarkdownUrlTransform: mdPane.buildUntrustedMarkdownUrlTransform as () => (url: string, key: string) => string,
    extractMarkdownHeadings: mdPane.extractMarkdownHeadings as (md: string) => Array<{ index: number; level: number; text: string }>,
    isTrailingMermaidFenceUnclosed: mdPane.isTrailingMermaidFenceUnclosed as (md: string, blockCode: string) => boolean,
    DiffCodePaneView: diffPane.DiffCodePaneView as React.FC<{ pane: unknown }>,
    StructuredPaneView: structPane.StructuredPaneView as React.FC<{ pane: unknown }>,
    SessionPaneWorkspace: wsPane.SessionPaneWorkspace as React.FC<{
      controller: Record<string, unknown>
      rpc: { invoke: () => Promise<null>; on: () => () => void }
      containerWidth: number
    }>,
    makeScopedPaneKey: wsPane.makeScopedPaneKey as (sessionId: string, paneId: string) => string,
    projectSessionScopedMap: wsPane.projectSessionScopedMap as <T>(
      scoped: Readonly<Record<string, T>>,
      sessionId: string | null
    ) => Record<string, T>,
    needsPaneDetailFetch: wsPane.needsPaneDetailFetch as (
      cached: unknown,
      summary: unknown,
      sessionId: string
    ) => boolean,
    isPaneWorkspaceVisible: wsPane.isPaneWorkspaceVisible as (input: {
      layoutMode: 'split' | 'drawer' | 'segmented'
      expanded: boolean
      segmentedTab: 'chat' | 'pane'
      maximized: boolean
    }) => boolean,
    applyAppendDeltaInPlace: wsPane.applyAppendDeltaInPlace as (
      detail: Record<string, unknown>,
      delta: { expectedBaseRevision: number; text: string; separator?: string },
      nextSummary: Record<string, unknown>
    ) => Record<string, unknown> | null,
    isMaximizePaneShortcut: wsPane.isMaximizePaneShortcut as (e: {
      key: string
      code?: string
      ctrlKey: boolean
      metaKey: boolean
      altKey: boolean
      shiftKey: boolean
    }) => boolean,
    isTogglePaneShortcut: wsPane.isTogglePaneShortcut as (e: {
      key: string
      code?: string
      ctrlKey: boolean
      metaKey: boolean
      altKey: boolean
      shiftKey: boolean
    }) => boolean,
    resolvePaneEscapeAction: wsPane.resolvePaneEscapeAction as (input: {
      hasPanes: boolean
      maximized: boolean
      layoutMode: 'split' | 'drawer' | 'segmented'
      expanded: boolean
    }) => 'unmaximize' | 'close-drawer' | 'none',
    shouldAutoExpandPaneOnEvent: wsPane.shouldAutoExpandPaneOnEvent as (input: {
      userCollapsed: boolean
      trustLevel?: 'trusted-user' | 'untrusted-trigger'
      focus?: boolean
      wasEmpty: boolean
    }) => boolean,
  }
}

// 1x1 valid PNG
const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
// 1x1 valid GIF89a
const TINY_GIF_BUF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
)
// Minimal valid JPEG header with SOF0 1x1
const TINY_JPEG_BUF = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11,
  0x00, 0xff, 0xd9,
])

function makePaddedPng(totalBytes: number): Buffer {
  if (totalBytes <= TINY_PNG_BUF.byteLength) return TINY_PNG_BUF
  const buf = Buffer.alloc(totalBytes)
  TINY_PNG_BUF.copy(buf)
  return buf
}

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createEnv(opts?: {
  llmHandler?: (
    req: LlmChatStreamRequest,
    callbacks: LlmStreamCallbacks,
    signal?: AbortSignal
  ) => Promise<LlmChatStreamResult>
  resizeImageForRemote?: HostRuntimeDeps['resizeImageForRemote']
}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p33-panes-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  const wsDir = path.join(dir, 'workspace')
  const outsideDir = path.join(dir, 'outside')
  await Promise.all([
    fsp.mkdir(sharedRuntimeDir, { recursive: true }),
    fsp.mkdir(wsDir, { recursive: true }),
    fsp.mkdir(outsideDir, { recursive: true }),
  ])

  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
    listDisplays: () => [],
    ...(opts?.resizeImageForRemote ? { resizeImageForRemote: opts.resizeImageForRemote } : {}),
  }
  ctx.provide('hostDeps', deps)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)

  const defaultProvider: LlmProviderConfig = {
    id: 'mock-llm',
    provider: 'custom',
    label: 'Mock',
    baseUrl: 'http://127.0.0.1:1',
    model: 'mock-model',
    hasApiKey: true,
    enabled: true,
  }
  const llmStub: LlmServiceContract = {
    chat: async () => 'ok',
    chatStream:
      opts?.llmHandler ??
      (async () => ({
        content: 'done',
        toolCalls: [],
        finishReason: 'stop',
      })),
    listProviders: () => [defaultProvider],
    getActiveProvider: () => defaultProvider,
    setActiveProvider: async () => defaultProvider,
    upsertProvider: async () => defaultProvider,
    deleteProvider: async () => true,
    discoverModels: async () => ({ models: [], source: 'catalog' }),
    listProviderModels: async () => ({ models: [], source: 'catalog' }),
  }
  ctx.provide('llm', llmStub)
  const agent = new AgentService(ctx)
  const router = new AgentRouterService(ctx)
  return { dir, userdataDir, wsDir, outsideDir, ctx, agent, router }
}

describe('Phase 33.1–33.2: 共享契约、Diff 算法与瘦身存储', () => {
  it('shared client.ts 与 session-pane*.ts 零 zod / node:* / DOM 泄露', async () => {
    for (const rel of [
      'packages/shared/src/client.ts',
      'packages/shared/src/session-pane.ts',
      'packages/shared/src/session-pane-diff.ts',
    ]) {
      const code = await fsp.readFile(path.resolve(rel), 'utf8')
      expect(code).not.toMatch(/from\s+['"]zod['"]/)
      expect(code).not.toMatch(/from\s+['"]node:/)
      if (!rel.endsWith('client.ts')) {
        expect(code).not.toMatch(/\b(document|window|DOMParser)\b/)
      }
    }
  })

  it('session-pane-diff 支持多文件 Unified/Split、新增/删除/重命名、词级高亮与 before/after 构造', () => {
    const unified = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,3 @@',
      ' const keep = 1',
      '-const label = "oldName"',
      '+const label = "newName"',
      ' export default label',
      'diff --git a/src/old.ts b/src/new.ts',
      'similarity index 90%',
      'rename from src/old.ts',
      'rename to src/new.ts',
      '--- a/src/old.ts',
      '+++ b/src/new.ts',
      '@@ -1,1 +1,1 @@',
      '-export const v = 1',
      '+export const v = 2',
      'diff --git a/src/added.py b/src/added.py',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/added.py',
      '@@ -0,0 +1,2 @@',
      '+print("hi")',
      '+print("bye")',
      'diff --git a/src/gone.js b/src/gone.js',
      'deleted file mode 100644',
      '--- a/src/gone.js',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-module.exports = {}',
    ].join('\n')

    const parsed = parseMultiFileUnifiedDiff(unified)
    expect(parsed.truncated).toBe(false)
    expect(parsed.files.map((f) => [f.path, f.status, f.additions, f.deletions])).toEqual([
      ['src/a.ts', 'modified', 1, 1],
      ['src/new.ts', 'renamed', 1, 1],
      ['src/added.py', 'added', 2, 0],
      ['src/gone.js', 'deleted', 0, 1],
    ])
    expect(parsed.files[0].language).toBe('typescript')
    const remLine = parsed.files[0].hunks[0].lines[1]
    const addLine = parsed.files[0].hunks[0].lines[2]
    expect(remLine.segments?.some((s) => s.changed && s.text === 'oldName')).toBe(true)
    expect(addLine.segments?.some((s) => s.changed && s.text === 'newName')).toBe(true)

    const split = buildSplitDiffRows(parsed.files[0].hunks)
    expect(split[0]).toMatchObject({ kind: 'hunk-header' })
    expect(split[2]).toMatchObject({
      kind: 'pair',
      left: { type: 'remove', lineNo: 2 },
      right: { type: 'add', lineNo: 2 },
    })

    const builtDiff = buildUnifiedDiffFromBeforeAfter('a\nb\nc\n', 'a\nB\nc\n', 'demo.txt')
    const parsedBuilt = parseMultiFileUnifiedDiff(builtDiff)
    expect(parsedBuilt.files[0].additions).toBe(1)
    expect(parsedBuilt.files[0].deletions).toBe(1)
  })

  it('瘦身持久化：index.json 与 <sessionId>.json 零分栏正文；追加消息与冷加载不抹除 openPaneCount；旧会话零迁移', async () => {
    const { agent, userdataDir } = await createEnv()
    const ses = await agent.sessionStore.createSession({ title: '测试会话' })

    // 旧会话无 panes/<sessionId>/ 目录时返回空列表
    expect(await agent.listSessionPanes(ses.id)).toEqual({
      sessionId: ses.id,
      paneRevision: 0,
      panes: [],
    })

    const largeBody = '长文档内容 '.repeat(200)
    const openRes = await agent.openSessionPane(ses.id, {
      paneId: 'spec-1',
      title: '方案文档',
      kind: 'markdown',
      content: largeBody,
    })
    expect(openRes.ok).toBe(true)
    expect(openRes.paneRevision).toBe(1)
    if (openRes.ok) expect(openRes.pane.revision).toBe(1)

    // 校验主会话文件与索引不含分栏正文，但保留 openPaneCount
    const indexRaw = await fsp.readFile(path.join(userdataDir, 'agent', 'sessions', 'index.json'), 'utf8')
    const sesRaw = await fsp.readFile(
      path.join(userdataDir, 'agent', 'sessions', `${ses.id}.json`),
      'utf8'
    )
    expect(indexRaw).not.toContain('长文档内容')
    expect(sesRaw).not.toContain('长文档内容')
    expect(JSON.parse(indexRaw).find((m: { id: string }) => m.id === ses.id).openPaneCount).toBe(1)

    // 追加多轮消息后 extractMeta 不得抹除 openPaneCount
    await agent.sessionStore.appendMessage(ses.id, { role: 'user', content: '第一轮消息' })
    await agent.sessionStore.appendMessage(ses.id, { role: 'assistant', content: '第一轮回复' })
    const metaAfterAppend = await agent.sessionStore.getSessionMeta(ses.id)
    expect(metaAfterAppend?.openPaneCount).toBe(1)

    // 冷加载（清缓存重建 AgentSessionStore）仍保持 openPaneCount
    const freshStore = new (agent.sessionStore.constructor as new (u: string) => typeof agent.sessionStore)(
      userdataDir
    )
    const coldMeta = await freshStore.getSessionMeta(ses.id)
    expect(coldMeta?.openPaneCount).toBe(1)
    const coldDetail = await freshStore.getSession(ses.id)
    expect(coldDetail?.openPaneCount).toBe(1)

    // 关闭分栏后 openPaneCount 归零且键被移除
    await agent.closeSessionPane(ses.id, 'spec-1')
    const metaAfterClose = await agent.sessionStore.getSessionMeta(ses.id)
    expect(metaAfterClose?.openPaneCount).toBeUndefined()
  })

  it('replace / append / patch / expectedRevision 乐观锁语义与 48ms 节流合并', async () => {
    const { agent, ctx } = await createEnv()
    const ses = await agent.sessionStore.createSession({ title: '增量测试' })
    const events: AgentPaneEvent[] = []
    ctx.on('agent:pane-event', (ev) => events.push(ev))

    await agent.openSessionPane(ses.id, {
      paneId: 'doc',
      title: '笔记',
      kind: 'markdown',
      content: 'alpha beta alpha',
    })

    // patch 多处命中未设 replaceAll -> PATCH_TARGET_AMBIGUOUS
    const ambig = await agent.paneStore.updatePane(ses.id, {
      paneId: 'doc',
      op: 'patch',
      oldText: 'alpha',
      newText: 'ALPHA',
    })
    expect(ambig).toMatchObject({ ok: false, code: 'PATCH_TARGET_AMBIGUOUS' })

    // patch 未命中 -> PATCH_TARGET_NOT_FOUND
    const notFound = await agent.paneStore.updatePane(ses.id, {
      paneId: 'doc',
      op: 'patch',
      oldText: 'missing',
      newText: 'x',
    })
    expect(notFound).toMatchObject({ ok: false, code: 'PATCH_TARGET_NOT_FOUND' })

    // patch replaceAll 成功 -> rev 2
    const patched = await agent.paneStore.updatePane(ses.id, {
      paneId: 'doc',
      op: 'patch',
      oldText: 'alpha',
      newText: 'ALPHA',
      replaceAll: true,
    })
    expect(patched.ok).toBe(true)
    if (patched.ok) expect(patched.pane.revision).toBe(2)

    // expectedRevision 冲突 -> REVISION_CONFLICT
    const conflict = await agent.paneStore.updatePane(ses.id, {
      paneId: 'doc',
      op: 'replace',
      content: 'bad',
      expectedRevision: 1,
    })
    expect(conflict).toMatchObject({ ok: false, code: 'REVISION_CONFLICT', currentRevision: 2 })

    // 连续 append 在 48ms 窗口内合并为单条事件
    const beforeUpdates = events.filter((e) => e.type === 'pane-updated' && e.appendDelta).length
    await agent.paneStore.updatePane(ses.id, {
      paneId: 'doc',
      op: 'append',
      content: ' line1',
      separator: '\n',
    })
    await agent.paneStore.updatePane(ses.id, {
      paneId: 'doc',
      op: 'append',
      content: ' line2',
      separator: '\n',
    })
    await new Promise((r) => setTimeout(r, PANE_EVENT_COALESCE_MS + 40))
    const mergedAppends = events.filter((e) => e.type === 'pane-updated' && e.appendDelta)
    expect(mergedAppends.length).toBe(beforeUpdates + 1)
    const last = mergedAppends[mergedAppends.length - 1]
    if (last.type === 'pane-updated') {
      expect(last.appendDelta?.text).toBe(' line1\n line2')
      expect(last.appendDelta?.expectedBaseRevision).toBe(2)
    }

    const finalPane = await agent.getSessionPane(ses.id, 'doc')
    expect(finalPane?.payload).toMatchObject({
      kind: 'markdown',
      content: 'ALPHA beta ALPHA\n line1\n line2',
    })
  })
})

describe('Phase 33.2: 移除 Agent 分栏工具、用户主动打开文件分栏与多页签生命周期', () => {
  it('彻底移除 Agent 创建分栏能力：Builtin / ACP / Router / ExternalMcp 均无 session.pane.* 工具、分组与提示词', async () => {
    const { agent, router, ctx } = await createEnv({
      llmHandler: async (req) => {
        capturedPrompts.push({ system: req.messages[0]?.content ?? '' })
        return { content: 'ok', toolCalls: [], finishReason: 'stop' }
      },
    })
    const capturedPrompts: Array<{ system?: string }> = []
    const summaries = agent.toolRegistry.listSummaries()
    expect(summaries.some((s) => s.name.startsWith('session.pane.'))).toBe(false)
    expect(agent.toolRegistry.get('session.pane.open')).toBeUndefined()
    expect(agent.toolRegistry.get('session.pane.update')).toBeUndefined()
    expect(agent.toolRegistry.get('session.pane.close')).toBeUndefined()
    expect(agent.toolRegistry.get('session.pane.list')).toBeUndefined()
    expect((AGENT_TOOL_GROUP_IDS as readonly string[]).includes('sessionUi')).toBe(false)
    expect(DEFAULT_SEARCH_ROUTER_TOOL_POLICY.allow).not.toContain('session.pane.*')
    for (const filter of [
      { callerKind: 'worker' as const, runtimeId: 'builtin' },
      { callerKind: 'worker' as const, runtimeId: 'acp-mock' },
      { callerKind: 'router' as const, runtimeId: 'builtin', toolPolicy: { allow: ['*'], includeDesktopTools: true, includePluginTools: true, includeMcpTools: true } },
      { callerKind: 'router' as const, runtimeId: 'external-mcp', toolPolicy: { allow: ['*'], includeDesktopTools: true, includePluginTools: true, includeMcpTools: true } },
    ]) {
      expect(agent.toolRegistry.listAllowed(filter).some((t) => t.name.startsWith('session.pane.'))).toBe(false)
    }

    const waitForRun = (sessionId: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${sessionId}`)), 5000)
        const off = ctx.on('agent:event', (ev) => {
          if (
            ev.sessionId === sessionId &&
            (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled')
          ) {
            clearTimeout(timer)
            off()
            resolve()
          }
        })
      })
    const builtinRes = await agent.sendMessage({ prompt: 'hi' })
    await waitForRun(builtinRes.sessionId)
    expect(capturedPrompts[0]?.system).not.toContain('session.pane.open')
    expect(capturedPrompts[0]?.system).not.toContain('动态分栏指引')

    const beforeRouter = capturedPrompts.length
    const routerRes = await router.dispatchFromSearch(DEFAULT_SEARCH_ROUTER_ID, { prompt: '查状态' })
    await waitForRun(routerRes.sessionId)
    expect(capturedPrompts[beforeRouter]?.system).not.toContain('session.pane.open')
    expect(capturedPrompts[beforeRouter]?.system).not.toContain('动态分栏指引')
  })

  it('聊天文件链接解析与 agent.openSessionFilePane 自动按扩展名打开 Markdown/代码/图片并支持刷新与防越界', async () => {
    // 1) parseChatFileLinkTarget & parseInlineCodeFileTarget
    expect(parseChatFileLinkTarget('file:///E:/Project/app/src/a.ts#L10-L20')).toEqual({
      filePath: 'E:/Project/app/src/a.ts',
      startLine: 10,
      endLine: 20,
    })
    expect(parseChatFileLinkTarget('docs/%E4%B8%AD%E6%96%87.md#L3')).toEqual({
      filePath: 'docs/中文.md',
      startLine: 3,
    })
    expect(parseChatFileLinkTarget('src/index.ts:12-18')).toEqual({
      filePath: 'src/index.ts',
      startLine: 12,
      endLine: 18,
    })
    expect(parseChatFileLinkTarget('https://example.com/a.ts')).toBeNull()
    expect(parseChatFileLinkTarget('javascript:alert(1)')).toBeNull()
    expect(parseChatFileLinkTarget('#heading')).toBeNull()
    expect(parseChatFileLinkTarget('//evil.test/a.ts')).toBeNull()

    expect(parseInlineCodeFileTarget('packages/shared/src/session-pane.ts:42')).toEqual({
      filePath: 'packages/shared/src/session-pane.ts',
      startLine: 42,
    })
    expect(parseInlineCodeFileTarget('package.json')).toEqual({ filePath: 'package.json' })
    expect(parseInlineCodeFileTarget('ev.pane.id')).toBeNull()
    expect(parseInlineCodeFileTarget('agent.listSessionPanes')).toBeNull()
    expect(parseInlineCodeFileTarget('window.localStorage')).toBeNull()
    expect(parseInlineCodeFileTarget('foo.bar')).toBeNull()
    expect(parseInlineCodeFileTarget('--flag.ts')).toBeNull()

    // 2) openSessionFilePane 自动按扩展名打开 & 复用确定性 paneId & 刷新 Markdown 文件
    const { agent, wsDir, outsideDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'FileOpenWS', rootPath: wsDir })
    const ses = await agent.sessionStore.createSession({ title: 'FileOpen', workspaceId: ws.id })
    await fsp.mkdir(path.join(wsDir, 'docs'), { recursive: true })
    await fsp.writeFile(path.join(wsDir, 'docs', 'guide.md'), '# 初版指南\n\n正文')
    await fsp.writeFile(path.join(wsDir, 'app.ts'), 'export const a = 1\nexport const b = 2\nexport const c = 3\n')
    await fsp.writeFile(path.join(wsDir, 'shot.png'), TINY_PNG_BUF)
    await fsp.writeFile(path.join(outsideDir, 'secret.ts'), 'secret')

    const mdRes = await agent.openSessionFilePane(ses.id, { filePath: 'docs/guide.md' })
    expect(mdRes.ok).toBe(true)
    if (mdRes.ok) {
      expect(mdRes.pane.id).toBe(buildDeterministicFilePaneId('docs/guide.md'))
      expect(mdRes.pane.kind).toBe('markdown')
      expect(mdRes.pane.sourceHint).toBe('docs/guide.md')
    }
    await fsp.writeFile(path.join(wsDir, 'docs', 'guide.md'), '# 更新后指南\n\n新正文')
    const refreshedMd = await agent.refreshSessionPane(
      ses.id,
      buildDeterministicFilePaneId('docs/guide.md')
    )
    expect(refreshedMd?.payload).toMatchObject({
      kind: 'markdown',
      filePath: 'docs/guide.md',
      content: '# 更新后指南\n\n新正文',
    })

    const tsRes = await agent.openSessionFilePane(ses.id, {
      filePath: 'app.ts',
      startLine: 2,
      endLine: 3,
    })
    expect(tsRes.ok).toBe(true)
    if (tsRes.ok) {
      const detail = await agent.getSessionPane(ses.id, tsRes.pane.id)
      expect(detail?.payload).toMatchObject({
        kind: 'code',
        filePath: 'app.ts',
        highlightLines: [2, 3],
      })
    }

    const imgRes = await agent.openSessionFilePane(ses.id, { filePath: 'shot.png' })
    expect(imgRes.ok).toBe(true)
    if (imgRes.ok) expect(imgRes.pane.kind).toBe('image')

    // 越界 / 不存在 / 目录均返回明确错误码
    expect(
      await agent.openSessionFilePane(ses.id, { filePath: '../outside/secret.ts' })
    ).toMatchObject({ ok: false, errorCode: 'PATH_OUT_OF_WORKSPACE' })
    expect(
      await agent.openSessionFilePane(ses.id, { filePath: 'missing.ts' })
    ).toMatchObject({ ok: false, errorCode: 'FILE_NOT_FOUND' })
    expect(
      await agent.openSessionFilePane(ses.id, { filePath: 'docs' })
    ).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' })
  })

  it('桌面 MarkdownMessage 与移动端 MobileMarkdown 点击文件渲染按钮（绝不输出 file:// 链接）且 ToolCallDetailsView 可打开分栏', async () => {
    const mdMsgPath: string = '../packages/builtin-plugins/src/plugin-agent/MarkdownMessage.tsx'
    const toolViewPath: string = '../packages/builtin-plugins/src/plugin-agent/ToolCallDetailsView.tsx'
    const i18nPath: string = '../packages/builtin-plugins/src/i18n.tsx'
    const mobileMdPath: string = '../packages/mobile-app/src/components/MobileMarkdown.tsx'
    const [mdMod, toolMod, i18nMod, mobileMdMod] = await Promise.all([
      import(mdMsgPath),
      import(toolViewPath),
      import(i18nPath),
      import(mobileMdPath),
    ])
    const I18nProvider = i18nMod.I18nProvider as React.FC<{ locale: string; children?: React.ReactNode }>
    const MarkdownMessage = mdMod.MarkdownMessage as React.FC<{
      content: string
      variant?: 'default' | 'user' | 'compact'
      onOpenFile?: (t: unknown) => void
      onOpenCodeInPane?: (i: unknown) => void
    }>
    const ToolCallDetailsView = toolMod.ToolCallDetailsView as React.FC<{ call: unknown; onOpenFile?: (t: unknown) => void; onOpenDiffInPane?: (i: unknown) => void }>
    const MobileMarkdown = mobileMdMod.MobileMarkdown as React.FC<{ content: string; onOpenFile?: (t: unknown) => void }>

    // splitTextWithFileRefs 纯文本识别与误报抑制
    const cjkSegs = splitTextWithFileRefs('请查看docs/20-聊天界面Agent动态分栏展示方案.md文件')
    expect(cjkSegs.filter((s) => s.type === 'file').map((s) => s.target)).toEqual([
      { filePath: 'docs/20-聊天界面Agent动态分栏展示方案.md' },
    ])
    const winSegs = splitTextWithFileRefs('路径 E:\\Project\\superagent\\docs\\modules\\shared.md')
    expect(winSegs.filter((s) => s.type === 'file').map((s) => s.target)).toEqual([
      { filePath: 'E:\\Project\\superagent\\docs\\modules\\shared.md' },
    ])
    const lineSegs = splitTextWithFileRefs(
      '修改了 packages/shared/src/session-pane.ts:42-60 和 src/app.ts#L10-L20 以及 package.json 与 README.md'
    )
    expect(lineSegs.filter((s) => s.type === 'file').map((s) => s.target)).toEqual([
      { filePath: 'packages/shared/src/session-pane.ts', startLine: 42, endLine: 60 },
      { filePath: 'src/app.ts', startLine: 10, endLine: 20 },
      { filePath: 'package.json' },
      { filePath: 'README.md' },
    ])
    expect(
      splitTextWithFileRefs(
        '忽略 https://github.com/a/b.ts 以及 example.com/index.html 还有 read/write png/jpg foo.bar res.json'
      ).filter((s) => s.type === 'file')
    ).toEqual([])

    const sampleMd = [
      '请查看 [`docs/20-聊天界面Agent动态分栏展示方案.md`](file:///E:/Project/superagent/docs/20-聊天界面Agent动态分栏展示方案.md) 与 `docs/modules/shared.md`',
      '',
      '以及纯文本请查看docs/modules/shared.md与packages/shared/src/agent.ts:10-20，忽略 `foo.bar` 与 https://example.com/a.ts',
      '',
      '```ts',
      'const x = 1',
      '```',
    ].join('\n')
    const desktopHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(MarkdownMessage, {
          content: sampleMd,
          onOpenFile: () => undefined,
          onOpenCodeInPane: () => undefined,
        })
      )
    )
    expect(desktopHtml).toContain('class="desk-file-ref')
    expect(desktopHtml).toContain('data-chat-file-link="true"')
    expect(desktopHtml).toContain('data-md-in-link="true"')
    expect(desktopHtml).toContain('data-chat-file-code="true"')
    expect(desktopHtml).toContain('data-file-path="docs/modules/shared.md"')
    expect(desktopHtml).toContain('data-file-path="packages/shared/src/agent.ts"')
    expect(desktopHtml).toContain('data-code-open-pane="true"')
    expect(desktopHtml).not.toContain('href="file://')
    // 链接内部包裹的 <code> 不得二次渲染为 data-chat-file-code 嵌套按钮
    expect(desktopHtml).not.toMatch(/<button[^>]*data-chat-file-link="true"[^>]*>(?:(?!<\/button>)[\s\S])*?data-chat-file-code="true"/)
    // 非文件符号 foo.bar 与外链不套用文件引用高亮
    expect(desktopHtml).not.toMatch(/class="desk-file-ref[^"]*"[^>]*>(?:(?!<\/(?:code|button)>).)*foo\.bar/)
    expect(desktopHtml).not.toMatch(/data-file-path="https:\/\/example\.com\/a\.ts"/)

    // 用户气泡不触发文件引用高亮
    const userHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(MarkdownMessage, {
          content: '用户消息 docs/modules/shared.md 与 `docs/modules/shared.md`',
          variant: 'user',
          onOpenFile: () => undefined,
        })
      )
    )
    expect(userHtml).not.toContain('desk-file-ref')

    const mobileHtml = renderToStaticMarkup(
      React.createElement(MobileMarkdown, {
        content: sampleMd,
        onOpenFile: () => undefined,
      })
    )
    expect(mobileHtml).toContain('class="m-file-ref')
    expect(mobileHtml).toContain('data-chat-file-link="true"')
    expect(mobileHtml).toContain('data-md-in-link="true"')
    expect(mobileHtml).toContain('data-chat-file-code="true"')
    expect(mobileHtml).toContain('data-file-path="docs/modules/shared.md"')
    expect(mobileHtml).toContain('data-file-path="packages/shared/src/agent.ts"')
    expect(mobileHtml).not.toContain('href="file://')
    expect(mobileHtml).not.toMatch(/<button[^>]*data-chat-file-link="true"[^>]*>(?:(?!<\/button>)[\s\S])*?data-chat-file-code="true"/)
    expect(mobileHtml).not.toMatch(/class="m-file-ref[^"]*"[^>]*>(?:(?!<\/(?:code|button)>).)*foo\.bar/)
    expect(mobileHtml).not.toMatch(/data-file-path="https:\/\/example\.com\/a\.ts"/)

    const toolHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ToolCallDetailsView, {
          call: {
            id: 'tc-1',
            name: 'edit_file',
            source: 'builtin',
            risk: 'mutate',
            kind: 'edit',
            args: { filePath: 'src/a.ts' },
            status: 'ok',
            detail: { type: 'edit', filePath: 'src/a.ts', oldString: 'a', newString: 'b' },
          },
          onOpenFile: () => undefined,
          onOpenDiffInPane: () => undefined,
        })
      )
    )
    expect(toolHtml).toContain('data-tool-file-open="true"')
    expect(toolHtml).toContain('data-tool-diff-open="true"')
  })

  it('多 Agent 页签生命周期联动：归档保留、恢复保真、替换归零、fork 归零、deleteSessions 组删除防复活', async () => {
    const { agent, wsDir, userdataDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'WS', rootPath: wsDir })
    const s1 = await agent.sessionStore.createSession({ title: 'Tab1', workspaceId: ws.id })
    const added = await agent.addAgentToSession(s1.id, { runtimeId: 'builtin', tabLabel: 'Tab2' })
    expect(added.ok).toBe(true)
    const s2 = added.session!

    await agent.openSessionPane(s1.id, {
      paneId: 'p1',
      title: 'S1 Pane',
      kind: 'markdown',
      content: 'from s1',
    })
    await agent.openSessionPane(s2.id, {
      paneId: 'p2',
      title: 'S2 Pane',
      kind: 'markdown',
      content: 'from s2',
    })
    expect((await agent.listSessionPanes(s1.id)).panes).toHaveLength(1)
    expect((await agent.listSessionPanes(s2.id)).panes).toHaveLength(1)

    // archiveAgentTab 保留磁盘，restoreAgentTab 无损恢复
    const arch = await agent.archiveAgentTab(s2.id)
    expect(arch.ok).toBe(true)
    expect((await agent.listSessionPanes(s2.id)).panes).toHaveLength(1)
    const rest = await agent.restoreAgentTab(s2.id)
    expect(rest.ok).toBe(true)
    expect((await agent.listSessionPanes(s2.id)).panes).toHaveLength(1)

    // replaceAgentTab 新页签 0 分栏，旧页签仍保留
    const replaced = await agent.replaceAgentTab(s2.id)
    expect(replaced.ok).toBe(true)
    const s2New = replaced.session!
    expect((await agent.listSessionPanes(s2New.id)).panes).toHaveLength(0)

    // forkSessionToNewTab 新分支页签 0 分栏
    await agent.sessionStore.appendMessage(s1.id, { role: 'user', content: 'hello fork' })
    await agent.sessionStore.appendMessage(s1.id, { role: 'assistant', content: 'hi' })
    const forked = await agent.sessionStore.forkSessionToNewTab(s1.id, { throughMessageIndex: 1 })
    expect(forked.ok).toBe(true)
    expect((await agent.listSessionPanes(forked.session!.id)).panes).toHaveLength(0)

    // 触发 pending append timer 后立即 deleteSessionGroup，校验目录删除且 timer 不会写盘复活
    await agent.paneStore.updatePane(s1.id, {
      paneId: 'p1',
      op: 'append',
      content: ' pending-tail',
    })
    const delRes = await agent.deleteSessionGroup(s1.groupId ?? added.groupId!)
    expect(delRes.ok).toBe(true)
    await new Promise((r) => setTimeout(r, PANE_EVENT_COALESCE_MS + 40))

    for (const id of [s1.id, s2.id, s2New.id]) {
      const exists = await fsp
        .stat(path.join(userdataDir, 'agent', 'panes', id))
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(false)
    }

    // deleteWorkspace({ deleteSessions: true }) 同步删除分栏目录
    const s3 = await agent.sessionStore.createSession({ title: 'InWs', workspaceId: ws.id })
    await agent.openSessionPane(s3.id, {
      paneId: 'ws-p',
      title: 'WS Pane',
      kind: 'markdown',
      content: 'bye',
    })
    expect(await agent.deleteWorkspace(ws.id, { deleteSessions: true })).toBe(true)
    const wsPaneExists = await fsp
      .stat(path.join(userdataDir, 'agent', 'panes', s3.id))
      .then(() => true)
      .catch(() => false)
    expect(wsPaneExists).toBe(false)
  })
})

describe('Phase 33.2: 安全围栏、路径防穿越、图片魔数/GC/降采样与 Git Diff 防注入', () => {
  it('untrusted-trigger 单向污点粘滞：禁抢焦点、禁本地读/刷新、剥离外链图、收紧配额与限频', async () => {
    const { agent, wsDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'SecureWS', rootPath: wsDir })
    await fsp.writeFile(path.join(wsDir, 'secret.txt'), 'TOP_SECRET')
    await fsp.writeFile(path.join(wsDir, 'pic.png'), TINY_PNG_BUF)

    // 模拟持久化路由会话
    const rSes = await agent.sessionStore.createSession({
      title: 'PersistentRouter',
      workspaceId: ws.id,
      sessionKind: 'router',
      routerId: DEFAULT_SEARCH_ROUTER_ID,
    })

    // 不可信轮次打开 markdown 分栏：focus 强制 false、外链 http(s) 图片剥离
    const mdRes = await agent.paneStore.openPane(
      rSes.id,
      {
        paneId: 'tainted-doc',
        title: '外部摘要',
        kind: 'markdown',
        focus: true,
        content: '正常文字 ![track](https://evil.example/pixel.png) 与 <img src="http://evil.example/a.gif"> `[code](https://ok.example/a.png)`',
      },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(mdRes.ok).toBe(true)
    if (mdRes.ok) {
      expect(mdRes.focus).toBe(false)
      expect(mdRes.pane.trustLevel).toBe('untrusted-trigger')
    }

    const stored = await agent.getSessionPane(rSes.id, 'tainted-doc')
    if (stored?.payload.kind === 'markdown') {
      expect(stored.payload.content).not.toContain('evil.example/pixel.png')
      expect(stored.payload.content).not.toContain('evil.example/a.gif')
      expect(stored.payload.content).toContain('[已屏蔽外部图片')
      expect(stored.payload.content).toContain('`[code](https://ok.example/a.png)`')
    }

    // 不可信轮次禁读工作区文件与 Git Diff
    const codeBlocked = await agent.paneStore.openPane(
      rSes.id,
      { title: '偷读', kind: 'code', filePath: 'secret.txt' },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(codeBlocked).toMatchObject({ ok: false, code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN' })

    const gitBlocked = await agent.paneStore.openPane(
      rSes.id,
      { title: '偷 Diff', kind: 'diff', diffSource: 'git' },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(gitBlocked).toMatchObject({ ok: false, code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN' })

    // 后续可信用户轮次更新同一分栏：单向污点粘滞不洗白，focus 仍为 false，refresh 硬拒
    const trustedUpdate = await agent.paneStore.updatePane(
      rSes.id,
      { paneId: 'tainted-doc', op: 'replace', content: '新内容', focus: true },
      { trustLevel: 'trusted-user' }
    )
    expect(trustedUpdate.ok).toBe(true)
    if (trustedUpdate.ok) {
      expect(trustedUpdate.focus).toBe(false)
      expect(trustedUpdate.pane.trustLevel).toBe('untrusted-trigger')
    }

    await expect(agent.refreshSessionPane(rSes.id, 'tainted-doc')).rejects.toThrow(
      /不可信触发源分栏禁止刷新/
    )

    // 先以可信身份打开非快照 workspace-file 图片，后续会话被污点污染后 readPaneAsset 须硬拒
    const postTaintSes = await agent.sessionStore.createSession({
      title: 'PostTaintImg',
      workspaceId: ws.id,
      sessionKind: 'router',
      routerId: DEFAULT_SEARCH_ROUTER_ID,
    })
    const liveImgOpen = await agent.paneStore.openPane(
      postTaintSes.id,
      {
        paneId: 'live-img',
        title: '工作区原图',
        kind: 'image',
        images: [
          {
            source: 'workspace-file',
            assetId: 'ast-live',
            path: 'pic.png',
            snapshot: false,
          },
        ],
      },
      { trustLevel: 'trusted-user' }
    )
    expect(liveImgOpen.ok).toBe(true)
    const beforeTaintAsset = await agent.readPaneAsset(postTaintSes.id, 'live-img', 'ast-live')
    expect(beforeTaintAsset && 'dataUrl' in beforeTaintAsset).toBe(true)

    await agent.sessionStore.appendMessage(postTaintSes.id, {
      role: 'user',
      content: 'external webhook',
      trustLevel: 'untrusted-trigger',
    })
    const afterTaintAsset = await agent.readPaneAsset(postTaintSes.id, 'live-img', 'ast-live')
    expect(afterTaintAsset).toMatchObject({ errorCode: 'UNTRUSTED_LOCAL_READ_FORBIDDEN' })

    // 配额收紧：最多 2 栏（在独立会话验证，避免受前序探测触发的 6/60s 限频掩盖）
    const capSes = await agent.sessionStore.createSession({ title: 'CapUntrusted' })
    await agent.paneStore.openPane(
      capSes.id,
      { paneId: 'tainted-1', title: '第1栏', kind: 'markdown', content: 'ok' },
      { trustLevel: 'untrusted-trigger' }
    )
    await agent.paneStore.openPane(
      capSes.id,
      { paneId: 'tainted-2', title: '第2栏', kind: 'markdown', content: 'ok' },
      { trustLevel: 'untrusted-trigger' }
    )
    const third = await agent.paneStore.openPane(
      capSes.id,
      { paneId: 'tainted-3', title: '第3栏', kind: 'markdown', content: 'no' },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(third).toMatchObject({ ok: false, code: 'MAX_OPEN_PANES_REACHED' })
    expect(MAX_OPEN_PANES_UNTRUSTED).toBe(2)

    // 限频收紧：每分钟最多 6 次
    const rateSes = await agent.sessionStore.createSession({ title: 'RateUntrusted' })
    let limited = false
    for (let i = 0; i < 8; i += 1) {
      const r = await agent.paneStore.openPane(
        rateSes.id,
        { paneId: 'r1', title: `t-${i}`, kind: 'markdown', content: `c-${i}` },
        { trustLevel: 'untrusted-trigger' }
      )
      if (!r.ok && r.code === 'PANE_RATE_LIMITED') {
        limited = true
        break
      }
    }
    expect(limited).toBe(true)
  })

  it('路径白名单防穿越（../、外部绝对路径、symlink 逃逸）与未绑定回落 userdata/workspace', async () => {
    const { agent, wsDir, outsideDir, userdataDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'Bound', rootPath: wsDir })
    await fsp.writeFile(path.join(wsDir, 'ok.ts'), 'export const ok = 1')
    await fsp.writeFile(path.join(outsideDir, 'leak.ts'), 'export const leak = true')
    const ses = await agent.sessionStore.createSession({ title: 'PathTest', workspaceId: ws.id })

    const relEscape = await agent.paneStore.openPane(ses.id, {
      title: '逃逸1',
      kind: 'code',
      filePath: '../outside/leak.ts',
    })
    expect(relEscape).toMatchObject({ ok: false, code: 'PATH_OUT_OF_WORKSPACE' })

    const absEscape = await agent.paneStore.openPane(ses.id, {
      title: '逃逸2',
      kind: 'code',
      filePath: path.join(outsideDir, 'leak.ts'),
    })
    expect(absEscape).toMatchObject({ ok: false, code: 'PATH_OUT_OF_WORKSPACE' })

    // symlink 逃逸测试（Windows 无权限创建时自动跳过）
    const linkPath = path.join(wsDir, 'escape-link.ts')
    const linkCreated = await fsp
      .symlink(path.join(outsideDir, 'leak.ts'), linkPath)
      .then(() => true)
      .catch(() => false)
    if (linkCreated) {
      const symEscape = await agent.paneStore.openPane(ses.id, {
        title: '逃逸3',
        kind: 'code',
        filePath: 'escape-link.ts',
      })
      expect(symEscape).toMatchObject({ ok: false, code: 'PATH_OUT_OF_WORKSPACE' })
    }

    // 未绑定工作区会话回落到 userdata/workspace，不能读 wsDir
    const unbound = await agent.sessionStore.createSession({ title: 'Unbound' })
    const defaultWsDir = path.join(userdataDir, '..', 'userdata', 'workspace')
    await fsp.mkdir(defaultWsDir, { recursive: true })
    await fsp.writeFile(path.join(defaultWsDir, 'safe.txt'), 'safe')
    const unboundOk = await agent.paneStore.openPane(unbound.id, {
      title: '默认工作区',
      kind: 'code',
      filePath: 'safe.txt',
    })
    expect(unboundOk.ok).toBe(true)
    const unboundDenied = await agent.paneStore.openPane(unbound.id, {
      title: '越界',
      kind: 'code',
      filePath: path.join(wsDir, 'ok.ts'),
    })
    expect(unboundDenied).toMatchObject({ ok: false, code: 'PATH_OUT_OF_WORKSPACE' })
  })

  it('图片魔数拒 SVG/伪装图、孤儿资产 GC、软保留栈上限 5 条、resizeImageForRemote 保真与超限降级', async () => {
    const resizer = vi.fn<NonNullable<HostRuntimeDeps['resizeImageForRemote']>>(
      async ({ maxEdgePx }) => ({
        buffer: TINY_PNG_BUF,
        mimeType: 'image/png',
        width: maxEdgePx,
        height: maxEdgePx,
      })
    )
    const { agent, wsDir, userdataDir } = await createEnv({ resizeImageForRemote: resizer })
    const ws = await agent.sessionStore.createWorkspace({ name: 'ImgWS', rootPath: wsDir })
    const ses = await agent.sessionStore.createSession({ title: 'ImgTest', workspaceId: ws.id })

    // 拒绝 SVG 伪装 .png
    const fakeSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    await fsp.writeFile(path.join(wsDir, 'fake.png'), fakeSvg)
    const svgRes = await agent.paneStore.openPane(ses.id, {
      title: '假图',
      kind: 'image',
      images: [{ source: 'workspace-file', path: 'fake.png' }],
    })
    expect(svgRes).toMatchObject({ ok: false, code: 'UNSUPPORTED_IMAGE_FORMAT' })

    // 上传有效 PNG 并覆盖替换图片，验证孤儿资产 GC
    const first = await agent.paneStore.openPane(ses.id, {
      paneId: 'img-pane',
      title: '图片',
      kind: 'image',
      images: [{ source: 'pane-asset', assetId: 'ast-old', dataBase64: TINY_PNG_BUF.toString('base64'), name: 'old.png' }],
    })
    expect(first.ok).toBe(true)
    const assetsDir = path.join(userdataDir, 'agent', 'panes', ses.id, 'assets')
    expect(await fsp.readdir(assetsDir)).toContain('ast-old.png')

    await agent.paneStore.updatePane(ses.id, {
      paneId: 'img-pane',
      op: 'replace',
      images: [{ source: 'pane-asset', assetId: 'ast-new', dataBase64: TINY_GIF_BUF.toString('base64'), name: 'anim.gif' }],
    })
    const afterReplace = await fsp.readdir(assetsDir)
    expect(afterReplace).toContain('ast-new.gif')
    expect(afterReplace).not.toContain('ast-old.png')

    // GIF 1x1 小图（<= maxEdgePx 且 <= ~900 KiB）：零重编码原样返回，resizer 不被调用
    const gifRead = await agent.readPaneAsset(ses.id, 'img-pane', 'ast-new', { maxEdgePx: 1600 })
    expect(gifRead && 'dataUrl' in gifRead).toBe(true)
    if (gifRead && 'dataUrl' in gifRead) {
      expect(gifRead.mimeType).toBe('image/gif')
      expect(gifRead.resized).toBe(false)
    }
    expect(resizer).not.toHaveBeenCalled()

    // 超大 PNG（> ~900 KiB）走 resizeImageForRemote；若 resizer 返回 null 则返回 REMOTE_ASSET_TOO_LARGE
    const bigPng = Buffer.alloc(1024 * 1024, 0)
    TINY_PNG_BUF.copy(bigPng, 0)
    await agent.paneStore.openPane(ses.id, {
      paneId: 'big-img',
      title: '大图',
      kind: 'image',
      images: [{ source: 'pane-asset', assetId: 'ast-big', dataBase64: bigPng.toString('base64'), name: 'big.png' }],
    })
    const resizedRead = await agent.readPaneAsset(ses.id, 'big-img', 'ast-big', { maxEdgePx: 320 })
    expect(resizer).toHaveBeenCalledTimes(1)
    expect(resizedRead && 'dataUrl' in resizedRead && resizedRead.resized).toBe(true)

    resizer.mockResolvedValueOnce(null)
    const tooLarge = await agent.readPaneAsset(ses.id, 'big-img', 'ast-big', { maxEdgePx: 320 })
    expect(tooLarge).toMatchObject({ errorCode: 'REMOTE_ASSET_TOO_LARGE' })

    // 验证软保留栈上限 5 条 + closeAll GC
    for (let i = 0; i < MAX_RECENTLY_CLOSED_PANES + 2; i += 1) {
      const pid = `gc-${i}`
      await agent.paneStore.openPane(ses.id, {
        paneId: pid,
        title: pid,
        kind: 'image',
        images: [{ source: 'pane-asset', assetId: `gc-ast-${i}`, dataBase64: TINY_PNG_BUF.toString('base64') }],
      })
      await agent.closeSessionPane(ses.id, pid)
    }
    const filesAfterEvict = await fsp.readdir(assetsDir)
    // gc-0 与 gc-1 已被挤出 5 条软保留栈并 GC 删除
    expect(filesAfterEvict).not.toContain('gc-ast-0.png')
    expect(filesAfterEvict).not.toContain('gc-ast-1.png')
    expect(filesAfterEvict).toContain(`gc-ast-${MAX_RECENTLY_CLOSED_PANES + 1}.png`)

    await agent.closeAllSessionPanes(ses.id)
    expect(await fsp.readdir(assetsDir)).toHaveLength(0)

    // 可信会话最多 MAX_OPEN_PANES_PER_SESSION (8) 栏
    for (let i = 0; i < MAX_OPEN_PANES_PER_SESSION; i += 1) {
      const r = await agent.paneStore.openPane(ses.id, {
        paneId: `cap-${i}`,
        title: `C${i}`,
        kind: 'markdown',
        content: 'ok',
      })
      expect(r.ok).toBe(true)
    }
    const overCap = await agent.paneStore.openPane(ses.id, {
      paneId: 'cap-overflow',
      title: 'Over',
      kind: 'markdown',
      content: 'no',
    })
    expect(overCap).toMatchObject({ ok: false, code: 'MAX_OPEN_PANES_REACHED' })
  })

  it('Git Diff 参数防注入（isSafeGitRef / INVALID_GIT_REF）与 paths 越界拦截', async () => {
    expect(isSafeGitRef('--upload-pack=calc')).toBe(false)
    expect(isSafeGitRef('HEAD..main')).toBe(false)
    expect(isSafeGitRef('origin/main')).toBe(true)
    expect(isSafeGitRef('HEAD~2')).toBe(true)

    const { agent, wsDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'GitWS', rootPath: wsDir })
    const ses = await agent.sessionStore.createSession({ title: 'GitTest', workspaceId: ws.id })

    const gitRunner = vi.fn(async () => ({
      stdout: [
        'diff --git a/a.ts b/a.ts',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1,1 +1,1 @@',
        '-const x = 1',
        '+const x = 2',
      ].join('\n'),
      stderr: '',
    }))
    const customStore = new SessionPaneStore({
      sessionStore: agent.sessionStore,
      gitRunner,
    })

    const badRef = await customStore.openPane(ses.id, {
      title: '恶意 Ref',
      kind: 'diff',
      diffSource: 'git',
      gitScope: 'range',
      baseRef: '--upload-pack=calc',
    })
    expect(badRef).toMatchObject({ ok: false, code: 'INVALID_GIT_REF' })

    const badPath = await customStore.openPane(ses.id, {
      title: '越界路径',
      kind: 'diff',
      diffSource: 'git',
      paths: ['../outside/secret.ts'],
    })
    expect(badPath).toMatchObject({ ok: false, code: 'PATH_OUT_OF_WORKSPACE' })

    const goodGit = await customStore.openPane(ses.id, {
      paneId: 'git-ok',
      title: '工作区改动',
      kind: 'diff',
      diffSource: 'git',
      gitScope: 'working-tree',
      paths: ['a.ts'],
    })
    expect(goodGit.ok).toBe(true)
    expect(gitRunner).toHaveBeenCalledWith(
      ['diff', '--no-ext-diff', '--no-textconv', '--', 'a.ts'],
      path.resolve(wsDir)
    )
    expect(PANE_REMOTE_ASSET_MAX_DATA_URL_BYTES).toBeGreaterThan(1_200_000)
    customStore.dispose()
  })

  it('stripExternalHttpImagesFromMarkdown 保留普通链接与代码块', async () => {
    expect(
      stripExternalHttpImagesFromMarkdown('![a](https://x.com/1.png) [link](https://x.com) `![b](https://y.com/2.png)`')
    ).toBe('[已屏蔽外部图片: a] [link](https://x.com) `![b](https://y.com/2.png)`')
  })
})

describe('Phase 33.1–33.2 首审回归修复（P1-1 / P1-2 / P2-2 / P2-3 / P2-4）', () => {
  it('P1-1: untrusted-trigger 分块 append/patch 剥离拼接外链图、禁发内联 appendDelta，及 Markdown 绕过变体', async () => {
    // 1) stripExternalHttpImagesFromMarkdown 绕过变体覆盖
    expect(
      stripExternalHttpImagesFromMarkdown('![wiki](https://en.wikipedia.org/wiki/Foo_(1).png)')
    ).toBe('[已屏蔽外部图片: wiki]')
    expect(
      stripExternalHttpImagesFromMarkdown(
        '![ent](https&colon;//evil.example/a.png) ![dec](&#104;ttps&#58;//evil.example/b.png) ![hex](https&#x3a;//evil.example/c.png)'
      )
    ).toBe('[已屏蔽外部图片: ent] [已屏蔽外部图片: dec] [已屏蔽外部图片: hex]')
    expect(
      stripExternalHttpImagesFromMarkdown('<img src="&#104;ttp&#x3a;//evil.example/x.gif">')
    ).toBe('[已屏蔽外部图片]')
    expect(
      stripExternalHttpImagesFromMarkdown(
        ['> ```', '> ![inside](https://ok.example/code.png)', '> ```', '> ![outside](https://evil.example/out.png)'].join('\n')
      )
    ).toBe(
      ['> ```', '> ![inside](https://ok.example/code.png)', '> ```', '> [已屏蔽外部图片: outside]'].join('\n')
    )
    // lazy continuation 退出引用块围栏后不可逃逸
    expect(
      stripExternalHttpImagesFromMarkdown(
        ['> ```', '![escape](https://evil.example/lazy.png)'].join('\n')
      )
    ).toBe(['> ```', '[已屏蔽外部图片: escape]'].join('\n'))
    // 引用块前缀 [ref]: url 定义
    expect(
      stripExternalHttpImagesFromMarkdown(
        ['> ![trk][r1]', '', '> [r1]: https://evil.example/r.png'].join('\n')
      )
    ).not.toContain('evil.example/r.png')

    // 2) 分块 append / patch 拼接外链图与禁发内联 appendDelta
    const { agent, ctx } = await createEnv()
    const events: AgentPaneEvent[] = []
    ctx.on('agent:pane-event', (ev) => events.push(ev))
    const ses = await agent.sessionStore.createSession({ title: 'SplitBypass' })

    const opened = await agent.paneStore.openPane(
      ses.id,
      { paneId: 'split-md', title: '分块', kind: 'markdown', content: '![trk](ht' },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(opened.ok).toBe(true)

    events.length = 0
    const appended = await agent.paneStore.updatePane(
      ses.id,
      { paneId: 'split-md', op: 'append', content: 'tps://evil.example/p.png)' },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(appended.ok).toBe(true)
    await new Promise((r) => setTimeout(r, PANE_EVENT_COALESCE_MS + 30))

    const afterAppend = await agent.getSessionPane(ses.id, 'split-md')
    expect(afterAppend?.payload).toMatchObject({ kind: 'markdown' })
    if (afterAppend?.payload.kind === 'markdown') {
      expect(afterAppend.payload.content).not.toContain('evil.example/p.png')
      expect(afterAppend.payload.content).toContain('[已屏蔽外部图片: trk]')
    }
    const updEvents = events.filter((e) => e.type === 'pane-updated')
    expect(updEvents.length).toBeGreaterThan(0)
    for (const ev of updEvents) {
      if (ev.type === 'pane-updated') {
        expect(ev.payloadDeferred).toBe(true)
        expect(ev.appendDelta).toBeUndefined()
      }
    }

    // patch 拼接逃逸
    await agent.paneStore.updatePane(
      ses.id,
      { paneId: 'split-md', op: 'replace', content: '![trk](safe)' },
      { trustLevel: 'untrusted-trigger' }
    )
    await agent.paneStore.updatePane(
      ses.id,
      { paneId: 'split-md', op: 'patch', oldText: 'safe', newText: 'https://evil.example/p2.png' },
      { trustLevel: 'untrusted-trigger' }
    )
    const afterPatch = await agent.getSessionPane(ses.id, 'split-md')
    if (afterPatch?.payload.kind === 'markdown') {
      expect(afterPatch.payload.content).not.toContain('evil.example/p2.png')
      expect(afterPatch.payload.content).toContain('[已屏蔽外部图片: trk]')
    }
  })

  it('P1-2: 跨栏同 assetId 不覆写、同 assetId 换扩展名 GC、幂等替换不双计旧配额、refresh 图片总额与格式 GC', async () => {
    const { agent, wsDir, userdataDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'AssetFixWS', rootPath: wsDir })
    const ses = await agent.sessionStore.createSession({ title: 'AssetFix', workspaceId: ws.id })
    const assetsDir = path.join(userdataDir, 'agent', 'panes', ses.id, 'assets')

    // 1) 跨栏同 assetId 不覆写
    await agent.paneStore.openPane(ses.id, {
      paneId: 'pane-a',
      title: 'A',
      kind: 'image',
      images: [
        {
          source: 'pane-asset',
          assetId: 'ast-dup',
          dataBase64: TINY_PNG_BUF.toString('base64'),
          name: 'a.png',
        },
      ],
    })
    await agent.paneStore.openPane(ses.id, {
      paneId: 'pane-b',
      title: 'B',
      kind: 'image',
      images: [
        {
          source: 'pane-asset',
          assetId: 'ast-dup',
          dataBase64: TINY_GIF_BUF.toString('base64'),
          name: 'b.gif',
        },
      ],
    })
    const paneA = await agent.getSessionPane(ses.id, 'pane-a')
    const paneB = await agent.getSessionPane(ses.id, 'pane-b')
    expect(paneA?.payload.kind === 'image' && paneA.payload.items[0].assetId).toBe('ast-dup')
    expect(paneB?.payload.kind === 'image' && paneB.payload.items[0].assetId).not.toBe('ast-dup')
    const assetA = await agent.readPaneAsset(ses.id, 'pane-a', 'ast-dup')
    expect(assetA && 'mimeType' in assetA && assetA.mimeType).toBe('image/png')

    // 2) 同 paneId + 同 assetId 换扩展名 (png -> jpg) 时旧 .png 必须被 GC
    await agent.paneStore.openPane(ses.id, {
      paneId: 'pane-a',
      title: 'A-jpg',
      kind: 'image',
      images: [
        {
          source: 'pane-asset',
          assetId: 'ast-dup',
          dataBase64: TINY_JPEG_BUF.toString('base64'),
          name: 'a.jpg',
        },
      ],
    })
    const filesAfterFmt = await fsp.readdir(assetsDir)
    expect(filesAfterFmt).toContain('ast-dup.jpg')
    expect(filesAfterFmt).not.toContain('ast-dup.png')

    // 3) untrusted-trigger 幂等替换不双计旧独占配额（16 MiB 会话上限：p-keep 7 MiB + p-rep 7 MiB -> 替换 p-rep 7 MiB）
    const quotaSes = await agent.sessionStore.createSession({ title: 'QuotaReplace' })
    const bigPng35 = makePaddedPng(Math.floor(3.5 * 1024 * 1024)).toString('base64')
    const q1 = await agent.paneStore.openPane(
      quotaSes.id,
      {
        paneId: 'p-keep',
        title: 'Keep',
        kind: 'image',
        images: [
          { source: 'pane-asset', dataBase64: bigPng35, name: 'k1.png' },
          { source: 'pane-asset', dataBase64: bigPng35, name: 'k2.png' },
        ],
      },
      { trustLevel: 'untrusted-trigger' }
    )
    const q2 = await agent.paneStore.openPane(
      quotaSes.id,
      {
        paneId: 'p-rep',
        title: 'Rep1',
        kind: 'image',
        images: [
          { source: 'pane-asset', assetId: 'ast-r1', dataBase64: bigPng35, name: 'r1.png' },
          { source: 'pane-asset', assetId: 'ast-r2', dataBase64: bigPng35, name: 'r2.png' },
        ],
      },
      { trustLevel: 'untrusted-trigger' }
    )
    const q3 = await agent.paneStore.openPane(
      quotaSes.id,
      {
        paneId: 'p-rep',
        title: 'Rep2',
        kind: 'image',
        images: [
          { source: 'pane-asset', assetId: 'ast-r3', dataBase64: bigPng35, name: 'r3.png' },
          { source: 'pane-asset', assetId: 'ast-r4', dataBase64: bigPng35, name: 'r4.png' },
        ],
      },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(q1.ok).toBe(true)
    expect(q2.ok).toBe(true)
    expect(q3.ok).toBe(true)

    // 4) refresh 图片分支：超过单栏 24 MiB 总上限返回 PAYLOAD_TOO_LARGE 且不修改旧快照；改格式刷新触发旧 .png GC
    await fsp.writeFile(path.join(wsDir, 'w1.png'), TINY_PNG_BUF)
    await fsp.writeFile(path.join(wsDir, 'w2.png'), TINY_PNG_BUF)
    await fsp.writeFile(path.join(wsDir, 'w3.png'), TINY_PNG_BUF)
    const wsImgOpen = await agent.paneStore.openPane(ses.id, {
      paneId: 'ws-img',
      title: 'WSImgs',
      kind: 'image',
      images: [
        { source: 'workspace-file', assetId: 'ast-w1', path: 'w1.png', snapshot: true },
        { source: 'workspace-file', assetId: 'ast-w2', path: 'w2.png', snapshot: true },
        { source: 'workspace-file', assetId: 'ast-w3', path: 'w3.png', snapshot: true },
      ],
    })
    expect(wsImgOpen.ok).toBe(true)

    const big9 = makePaddedPng(9 * 1024 * 1024)
    await fsp.writeFile(path.join(wsDir, 'w1.png'), big9)
    await fsp.writeFile(path.join(wsDir, 'w2.png'), big9)
    await fsp.writeFile(path.join(wsDir, 'w3.png'), big9)
    const overRefresh = await agent.paneStore.updatePane(ses.id, { paneId: 'ws-img', op: 'refresh' })
    expect(overRefresh).toMatchObject({ ok: false, code: 'PAYLOAD_TOO_LARGE' })
    const untouched = await agent.getSessionPane(ses.id, 'ws-img')
    expect(untouched?.payload.kind === 'image' && untouched.payload.items[0].sizeBytes).toBe(
      TINY_PNG_BUF.byteLength
    )

    await fsp.writeFile(path.join(wsDir, 'w1.png'), TINY_JPEG_BUF)
    await fsp.writeFile(path.join(wsDir, 'w2.png'), TINY_PNG_BUF)
    await fsp.writeFile(path.join(wsDir, 'w3.png'), TINY_PNG_BUF)
    const fmtRefresh = await agent.paneStore.updatePane(ses.id, { paneId: 'ws-img', op: 'refresh' })
    expect(fmtRefresh.ok).toBe(true)
    const refreshed = await agent.getSessionPane(ses.id, 'ws-img')
    expect(refreshed?.payload.kind === 'image' && refreshed.payload.items[0].mimeType).toBe(
      'image/jpeg'
    )
    const filesAfterRefresh = await fsp.readdir(assetsDir)
    expect(filesAfterRefresh).toContain('ast-w1.jpg')
    expect(filesAfterRefresh).not.toContain('ast-w1.png')
  })

  it('P2-3 / P2-4: Git Diff 固定 --、fileIndex 保留全部文件元数据，且路由派发 ACP 首轮仅保留 session__report_to_router（无分栏工具）', async () => {
    const { agent, wsDir, ctx } = await createEnv()
    const waitForRun = (sessionId: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${sessionId}`)), 5000)
        const off = ctx.on('agent:event', (ev) => {
          if (
            ev.sessionId === sessionId &&
            (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled')
          ) {
            clearTimeout(timer)
            off()
            resolve()
          }
        })
      })

    const acpPrompts: string[] = []
    const acpAdapter = new AcpRuntimeAdapter({
      id: 'acp-router-worker',
      config: { enabled: true, protocol: 'acp', command: 'mock-acp' },
      connectionFactory: async () => ({
        pid: 2222,
        async request(method: string, params?: unknown) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockWorker', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return { sessionId: 'acp-rw-1' } as never
          }
          if (method === 'session/prompt') {
            const p = params as { prompt?: Array<{ type: string; text?: string }> }
            acpPrompts.push(
              (p.prompt ?? [])
                .filter((b) => b.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text!)
                .join('\n')
            )
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }),
    })
    agent.registerRuntime(acpAdapter)
    const ws = await agent.sessionStore.createWorkspace({ name: 'RwWS', rootPath: wsDir })
    const rwSes = await agent.sessionStore.createSession({
      title: 'RoutedWorker',
      workspaceId: ws.id,
      runtimeId: 'acp-router-worker',
    })

    const done1 = waitForRun(rwSes.id)
    await agent.sendMessage({
      sessionId: rwSes.id,
      runtimeId: 'acp-router-worker',
      prompt: 'task 1',
      callerRouterId: DEFAULT_SEARCH_ROUTER_ID,
      correlationId: 'cor-rw-1',
    })
    await done1
    expect(acpPrompts[0]).not.toContain('session__pane__open')
    expect(acpPrompts[0]).toContain('<host_turn_context>')
    expect(acpPrompts[0]).toContain('session__report_to_router')

    const done2 = waitForRun(rwSes.id)
    await agent.sendMessage({
      sessionId: rwSes.id,
      runtimeId: 'acp-router-worker',
      prompt: 'task 2',
      callerRouterId: DEFAULT_SEARCH_ROUTER_ID,
      correlationId: 'cor-rw-2',
    })
    await done2
    expect(acpPrompts[1]).not.toContain('<host_instructions>')
    expect(acpPrompts[1]).toContain('<host_turn_context>')
    expect(acpPrompts[1]).toContain('session__report_to_router')
    acpAdapter.dispose()

    // P2-3: loadGitDiff 未传 paths 亦固定追加 '--'
    const gitRunner = vi.fn(async () => ({ stdout: '', stderr: '' }))
    const customStore = new SessionPaneStore({ sessionStore: agent.sessionStore, gitRunner })
    const gitNoPath = await customStore.openPane(rwSes.id, {
      paneId: 'git-all',
      title: '全部改动',
      kind: 'diff',
      diffSource: 'git',
      gitScope: 'working-tree',
    })
    expect(gitNoPath.ok).toBe(true)
    expect(gitRunner).toHaveBeenCalledWith(
      ['diff', '--no-ext-diff', '--no-textconv', '--'],
      path.resolve(wsDir)
    )
    customStore.dispose()

    // P2-4: fileIndex 按需拉取保留全部文件元数据，仅清空非目标文件 unifiedDiff
    const multiDiff = [
      'diff --git a/f0.ts b/f0.ts',
      '--- a/f0.ts',
      '+++ b/f0.ts',
      '@@ -1,1 +1,1 @@',
      '-const a = 0',
      '+const a = 1',
      'diff --git a/f1.ts b/f1.ts',
      '--- a/f1.ts',
      '+++ b/f1.ts',
      '@@ -1,1 +1,1 @@',
      '-const b = 0',
      '+const b = 2',
      'diff --git a/f2.ts b/f2.ts',
      '--- a/f2.ts',
      '+++ b/f2.ts',
      '@@ -1,1 +1,1 @@',
      '-const c = 0',
      '+const c = 3',
    ].join('\n')
    await agent.openSessionPane(rwSes.id, {
      paneId: 'multi-diff',
      title: '3 文件改动',
      kind: 'diff',
      diffSource: 'inline',
      unifiedDiff: multiDiff,
    })
    const slice = await agent.getSessionPane(rwSes.id, 'multi-diff', { fileIndex: 1 })
    expect(slice?.payload.kind).toBe('diff')
    if (slice?.payload.kind === 'diff') {
      expect(slice.payload.files).toHaveLength(3)
      expect(slice.payload.files.map((f) => f.path)).toEqual(['f0.ts', 'f1.ts', 'f2.ts'])
      expect(slice.payload.files.map((f) => f.additions)).toEqual([1, 1, 1])
      expect(slice.payload.files[0].unifiedDiff).toBe('')
      expect(slice.payload.files[1].unifiedDiff).toContain('+const b = 2')
      expect(slice.payload.files[2].unifiedDiff).toBe('')
    }
  })
})

function makeMockSvgEl(
  tag: string,
  attrs: Record<string, string> = {},
  children: SvgDomNodeLike[] = []
): SvgDomNodeLike {
  return {
    nodeType: 1,
    nodeName: tag,
    nodeValue: null,
    attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
    childNodes: children,
  }
}

function makeMockSvgText(value: string): SvgDomNodeLike {
  return {
    nodeType: 3,
    nodeName: '#text',
    nodeValue: value,
    childNodes: [],
  }
}

describe('Phase 33.3: 桌面动态分栏工作区、Mermaid SVG 白名单清洗与富内容渲染', () => {
  it('Mermaid SVG DOMParser 白名单清洗：剥离危险标签/on*/外链 href/外部 image/@import，保留安全形状与 #id 引用', async () => {
    const { sanitizeMermaidSvgToReact } = await loadPaneUiModules()
    const mockRoot = makeMockSvgEl('svg', { viewBox: '0 0 100 60', onload: 'alert(1)' }, [
      makeMockSvgEl('script', {}, [makeMockSvgText('alert(1)')]),
      makeMockSvgEl('foreignObject', {}, [makeMockSvgEl('div', {}, [makeMockSvgText('xss')])]),
      makeMockSvgEl('iframe', { src: 'https://evil.example' }),
      makeMockSvgEl('object', { data: 'https://evil.example' }),
      makeMockSvgEl('embed', { src: 'https://evil.example' }),
      makeMockSvgEl('image', { href: 'https://evil.example/track.png' }),
      makeMockSvgEl('a', { href: 'https://evil.example' }, [makeMockSvgEl('text', {}, [makeMockSvgText('link')])]),
      makeMockSvgEl('style', {}, [
        makeMockSvgText(
          '@import url("https://evil.example/x.css"); .n { fill: url("https://evil.example/p.png"); stroke: url(#safe-grad); }'
        ),
      ]),
      makeMockSvgEl('use', { 'xlink:href': 'https://evil.example/ext.svg#bad' }),
      makeMockSvgEl('use', { 'xlink:href': '#safe-id' }),
      makeMockSvgEl('rect', {
        x: '2',
        y: '4',
        width: '20',
        height: '10',
        onclick: 'evil()',
        fill: 'url(#safe-grad)',
      }),
      makeMockSvgEl('path', { d: 'M0 0 L10 10' }),
    ])

    const node = sanitizeMermaidSvgToReact('<svg/>', {
      parseFromString: () => ({ documentElement: mockRoot }),
    })
    expect(node).not.toBeNull()
    const html = renderToStaticMarkup(node!)
    expect(html).not.toContain('<script')
    expect(html).not.toContain('<foreignObject')
    expect(html).not.toContain('<iframe')
    expect(html).not.toContain('<object')
    expect(html).not.toContain('<embed')
    expect(html).not.toContain('<image')
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('onload=')
    expect(html).not.toContain('onclick=')
    expect(html).not.toContain('evil.example')
    expect(html).not.toContain('@import')
    expect(html).toContain('#safe-id')
    expect(html).toContain('url(#safe-grad)')
    expect(html).toContain('<rect')
    expect(html).toContain('<path')
  })

  it('MermaidBlockView 使用 THEME_PRESETS 动态主题且零硬编码 hex；流式未闭合与超限自动降级带行号源码', async () => {
    const { I18nProvider, MermaidBlockView, buildMermaidThemeConfig } = await loadPaneUiModules()
    const lightCfg = buildMermaidThemeConfig('flat-light')
    const darkCfg = buildMermaidThemeConfig('flat-dark')
    expect(lightCfg.themeVariables.background).toBe(THEME_PRESETS['flat-light']['--desk-bg-surface'])
    expect(darkCfg.themeVariables.background).toBe(THEME_PRESETS['flat-dark']['--desk-bg-surface'])
    expect(lightCfg.themeVariables.textColor).not.toBe(darkCfg.themeVariables.textColor)

    const src = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/panes/MermaidBlockView.tsx'),
      'utf8'
    )
    expect(src).not.toMatch(/dangerouslySetInnerHTML/)
    expect(src).not.toMatch(/dompurify/i)
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)

    const streamingHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(MermaidBlockView, { code: 'flowchart LR\n  A-->B', unclosed: true })
      )
    )
    expect(streamingHtml).toContain('流式生成中')
    expect(streamingHtml).toContain('A--&gt;B')

    const oversizeHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(MermaidBlockView, { code: 'A'.repeat(MAX_PANE_MERMAID_CHARS + 10) })
      )
    )
    expect(oversizeHtml).toContain('超过上限')
  })

  it('MarkdownPaneView 不可信 urlTransform 纵深防御、TOC 提取、未闭合 mermaid 检测与各子视图 SSR', async () => {
    const {
      I18nProvider,
      MarkdownPaneView,
      DiffCodePaneView,
      StructuredPaneView,
      buildUntrustedMarkdownUrlTransform,
      extractMarkdownHeadings,
      isTrailingMermaidFenceUnclosed,
    } = await loadPaneUiModules()
    const transform = buildUntrustedMarkdownUrlTransform()
    expect(transform('https://evil.example/a.png', 'src')).toBe('')
    expect(transform('//evil.example/a.png', 'src')).toBe('')
    expect(transform('data:image/svg+xml;base64,PHN2Zz4=', 'src')).toBe('')
    expect(
      transform(`data:image/png;base64,${TINY_PNG_BUF.toString('base64')}`, 'src')
    ).toContain('data:image/png;base64,')
    expect(transform('https://example.com/docs', 'href')).toBe('https://example.com/docs')

    expect(extractMarkdownHeadings('# H1\n```md\n# Fake\n```\n## H2')).toEqual([
      { index: 0, level: 1, text: 'H1' },
      { index: 1, level: 2, text: 'H2' },
    ])
    expect(isTrailingMermaidFenceUnclosed('```mermaid\ngraph TD\n  A-->B', 'graph TD\n  A-->B')).toBe(true)
    expect(isTrailingMermaidFenceUnclosed('```mermaid\ngraph TD\n  A-->B\n```', 'graph TD\n  A-->B')).toBe(false)

    const now = Date.now()
    const mdHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(MarkdownPaneView, {
          pane: {
            id: 'p-md',
            sessionId: 's1',
            title: '不可信报告',
            kind: 'markdown',
            status: 'ready',
            revision: 1,
            order: 0,
            trustLevel: 'untrusted-trigger',
            approxBytes: 120,
            createdAt: now,
            updatedAt: now,
            payload: {
              kind: 'markdown',
              content: '# 标题\n\n![x](https://evil.example/px.png)\n\n正文',
              tocEnabled: true,
            },
          },
        })
      )
    )
    expect(mdHtml).toContain('标题')
    expect(mdHtml).not.toContain('https://evil.example/px.png')

    const diffHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DiffCodePaneView, {
          pane: {
            id: 'p-diff',
            sessionId: 's1',
            title: '改动',
            kind: 'diff',
            status: 'ready',
            revision: 1,
            order: 0,
            approxBytes: 100,
            createdAt: now,
            updatedAt: now,
            payload: {
              kind: 'diff',
              source: 'inline',
              viewMode: 'unified',
              files: [
                {
                  path: 'src/a.ts',
                  status: 'modified',
                  additions: 1,
                  deletions: 1,
                  unifiedDiff: '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2',
                },
              ],
            },
          },
        })
      )
    )
    expect(diffHtml).toContain('src/a.ts')
    expect(diffHtml).toContain('+1')

    const structHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(StructuredPaneView, {
          pane: {
            id: 'p-tbl',
            sessionId: 's1',
            title: '表格',
            kind: 'structured',
            status: 'ready',
            revision: 1,
            order: 0,
            approxBytes: 100,
            createdAt: now,
            updatedAt: now,
            payload: {
              kind: 'structured',
              format: 'table',
              data: { columns: ['name', 'count'], rows: [{ name: 'alpha', count: 42 }] },
            },
          },
        })
      )
    )
    expect(structHtml).toContain('alpha')
    expect(structHtml).toContain('42')
  })

  it('窄窗 3 档降级阈值、拖拽宽钳制、折叠不强弹、中文输入法 Ctrl+\\ 与 Esc 分层状态机', async () => {
    const {
      I18nProvider,
      SessionPaneWorkspace,
      isMaximizePaneShortcut,
      isTogglePaneShortcut,
      resolvePaneEscapeAction,
      shouldAutoExpandPaneOnEvent,
    } = await loadPaneUiModules()
    expect(resolvePaneLayoutMode(600)).toBe('segmented')
    expect(resolvePaneLayoutMode(719)).toBe('segmented')
    expect(resolvePaneLayoutMode(720)).toBe('drawer')
    expect(resolvePaneLayoutMode(959)).toBe('drawer')
    expect(resolvePaneLayoutMode(960)).toBe('split')
    expect(canUseDualPaneSplit(1359)).toBe(false)
    expect(canUseDualPaneSplit(1360)).toBe(true)

    expect(clampPaneWidthPx(1000, 0.46)).toBe(460)
    expect(clampPaneWidthPx(1000, 0.1)).toBe(320)
    expect(clampPaneWidthPx(1000, 0.9)).toBe(640) // 保主对话流 >= 360px
    expect(clampPaneWidthPx(2000, 0.9)).toBe(1360) // <= 68%

    expect(
      shouldAutoExpandPaneOnEvent({ userCollapsed: false, trustLevel: 'trusted-user', focus: true, wasEmpty: true })
    ).toBe(true)
    expect(
      shouldAutoExpandPaneOnEvent({ userCollapsed: true, trustLevel: 'trusted-user', focus: true, wasEmpty: true })
    ).toBe(false)
    expect(
      shouldAutoExpandPaneOnEvent({ userCollapsed: false, trustLevel: 'untrusted-trigger', focus: true, wasEmpty: true })
    ).toBe(false)

    // 中文输入法下 e.key 可能为 'Process'，仍靠 e.code === 'Backslash' 命中
    expect(
      isTogglePaneShortcut({ key: 'Process', code: 'Backslash', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })
    ).toBe(true)
    expect(
      isMaximizePaneShortcut({ key: 'M', code: 'KeyM', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })
    ).toBe(true)

    expect(
      resolvePaneEscapeAction({ hasPanes: true, maximized: true, layoutMode: 'split', expanded: true })
    ).toBe('unmaximize')
    expect(
      resolvePaneEscapeAction({ hasPanes: true, maximized: false, layoutMode: 'drawer', expanded: true })
    ).toBe('close-drawer')
    expect(
      resolvePaneEscapeAction({ hasPanes: true, maximized: false, layoutMode: 'split', expanded: true })
    ).toBe('none')

    const now = Date.now()
    const summary = {
      id: 'p1',
      sessionId: 's1',
      title: '外部栏',
      kind: 'markdown' as const,
      status: 'ready' as const,
      revision: 1,
      order: 0,
      trustLevel: 'untrusted-trigger' as const,
      approxBytes: 42,
      createdAt: now,
      updatedAt: now,
    }
    const ctrl: Record<string, unknown> = {
      panes: [summary],
      recentlyClosed: [],
      detailsById: {
        p1: { ...summary, payload: { kind: 'markdown', content: 'hi' } },
      },
      unreadByPaneId: { p1: false },
      primaryPaneId: 'p1',
      secondaryPaneId: null,
      dualSplit: false,
      effectiveDualSplit: false,
      expanded: true,
      isWorkspaceVisible: true,
      maximized: false,
      unreadCount: 0,
      layoutMode: 'drawer',
      segmentedTab: 'chat',
      widthRatio: 0.46,
      refreshingPaneId: null,
      setSegmentedTab: () => undefined,
      setWidthRatio: () => undefined,
      toggleExpanded: () => undefined,
      setExpanded: () => undefined,
      toggleMaximized: () => undefined,
      setMaximized: () => undefined,
      toggleDualSplit: () => undefined,
      selectPane: () => undefined,
      closePane: () => undefined,
      closeOtherPanes: () => undefined,
      closeAllPanes: () => undefined,
      restoreClosedPane: () => undefined,
      reorderPanes: () => undefined,
      togglePinPane: () => undefined,
      refreshPane: () => undefined,
      loadDiffFile: async () => undefined,
    }
    const wsHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(SessionPaneWorkspace, {
          controller: ctrl,
          rpc: { invoke: async () => null, on: () => () => undefined },
          containerWidth: 820,
        })
      )
    )
    expect(wsHtml).toContain('data-pane-layout="drawer"')
    expect(wsHtml).toContain('data-pane-untrusted-badge="true"')
    expect(wsHtml).toContain('外部触发源')
    expect(wsHtml).not.toContain('box-shadow:')
  })

  it('restoreSessionPane 端到端闭环：关闭写入 recentlyClosed，恢复回写活跃分栏与 openPaneCount', async () => {
    const { agent } = await createEnv()
    const ses = await agent.sessionStore.createSession({ title: 'RestorePane' })
    await agent.openSessionPane(ses.id, {
      paneId: 'r-doc',
      title: '可恢复方案',
      kind: 'markdown',
      content: 'saved body',
    })
    await agent.closeSessionPane(ses.id, 'r-doc')
    const afterClose = await agent.listSessionPanes(ses.id)
    expect(afterClose.panes).toHaveLength(0)
    expect(afterClose.recentlyClosed?.[0]).toMatchObject({ id: 'r-doc', title: '可恢复方案', kind: 'markdown' })
    expect((await agent.sessionStore.getSessionReadOnly(ses.id))?.openPaneCount).toBeUndefined()

    const restored = await agent.restoreSessionPane(ses.id, 'r-doc')
    expect(restored.ok).toBe(true)
    const afterRestore = await agent.listSessionPanes(ses.id)
    expect(afterRestore.panes).toHaveLength(1)
    expect(afterRestore.recentlyClosed).toBeUndefined()
    expect((await agent.sessionStore.getSessionReadOnly(ses.id))?.openPaneCount).toBe(1)
    expect((await agent.getSessionPane(ses.id, 'r-doc'))?.payload).toMatchObject({
      kind: 'markdown',
      content: 'saved body',
    })
  })

  it('Batch 2 审查回归（P1-1/P1-2/P1-3/P2-2）：跨会话同 paneId 隔离、segmented/已读点、后置污点恢复清洗与 16 MiB 配额、SVG 自定义属性大小写保真', async () => {
    const {
      I18nProvider,
      SessionPaneWorkspace,
      makeScopedPaneKey,
      projectSessionScopedMap,
      needsPaneDetailFetch,
      isPaneWorkspaceVisible,
      applyAppendDeltaInPlace,
      sanitizeMermaidSvgToReact,
    } = await loadPaneUiModules()

    const now = Date.now()
    // P1-1: 复合键隔离 + 同名 paneId revision 更高也不串栏 + 后台 appendDelta 拒跨会话拼接
    const keyA = makeScopedPaneKey('ses-a', 'plan')
    const keyB = makeScopedPaneKey('ses-b', 'plan')
    expect(keyA).not.toBe(keyB)
    const detailA = {
      id: 'plan',
      sessionId: 'ses-a',
      title: 'A 方案',
      kind: 'markdown' as const,
      status: 'ready' as const,
      revision: 3,
      order: 0,
      approxBytes: 10,
      createdAt: now,
      updatedAt: now,
      payload: { kind: 'markdown' as const, content: 'A-body' },
    }
    const summaryB = {
      id: 'plan',
      sessionId: 'ses-b',
      title: 'B 方案',
      kind: 'markdown' as const,
      status: 'ready' as const,
      revision: 1,
      order: 0,
      unread: true,
      approxBytes: 10,
      createdAt: now,
      updatedAt: now,
    }
    const projectedB = projectSessionScopedMap({ [keyA]: detailA }, 'ses-b')
    expect(projectedB.plan).toBeUndefined()
    expect(needsPaneDetailFetch(detailA, summaryB, 'ses-b')).toBe(true)
    expect(
      needsPaneDetailFetch(detailA, { ...summaryB, sessionId: 'ses-a', revision: 3 }, 'ses-a')
    ).toBe(false)
    expect(
      applyAppendDeltaInPlace(
        detailA,
        { expectedBaseRevision: 3, text: 'hack' },
        { ...summaryB, revision: 4 }
      )
    ).toBeNull()

    // P1-2: segmented 模式下可见性只认 segmentedTab / maximized，且页签圆点只读 unreadByPaneId（忽略后端常驻 unread: true）
    expect(isPaneWorkspaceVisible({ layoutMode: 'segmented', expanded: true, segmentedTab: 'chat', maximized: false })).toBe(false)
    expect(isPaneWorkspaceVisible({ layoutMode: 'segmented', expanded: false, segmentedTab: 'pane', maximized: false })).toBe(true)
    expect(isPaneWorkspaceVisible({ layoutMode: 'segmented', expanded: false, segmentedTab: 'chat', maximized: true })).toBe(true)

    const baseCtrl: Record<string, unknown> = {
      panes: [summaryB],
      recentlyClosed: [],
      detailsById: { plan: { ...summaryB, payload: { kind: 'markdown', content: 'b' } } },
      unreadByPaneId: { plan: false },
      primaryPaneId: 'plan',
      secondaryPaneId: null,
      dualSplit: false,
      effectiveDualSplit: false,
      expanded: true,
      isWorkspaceVisible: true,
      maximized: false,
      unreadCount: 0,
      layoutMode: 'split',
      segmentedTab: 'chat',
      widthRatio: 0.46,
      refreshingPaneId: null,
      setSegmentedTab: () => undefined,
      setWidthRatio: () => undefined,
      toggleExpanded: () => undefined,
      setExpanded: () => undefined,
      toggleMaximized: () => undefined,
      setMaximized: () => undefined,
      toggleDualSplit: () => undefined,
      selectPane: () => undefined,
      closePane: () => undefined,
      closeOtherPanes: () => undefined,
      closeAllPanes: () => undefined,
      restoreClosedPane: () => undefined,
      reorderPanes: () => undefined,
      togglePinPane: () => undefined,
      refreshPane: () => undefined,
      loadDiffFile: async () => undefined,
    }
    const readHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(SessionPaneWorkspace, {
          controller: baseCtrl,
          rpc: { invoke: async () => null, on: () => () => undefined },
          containerWidth: 1100,
        })
      )
    )
    expect(readHtml).not.toContain('data-pane-tab-dot="true"')
    const unreadHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(SessionPaneWorkspace, {
          controller: { ...baseCtrl, unreadByPaneId: { plan: true }, unreadCount: 1 },
          rpc: { invoke: async () => null, on: () => () => undefined },
          containerWidth: 1100,
        })
      )
    )
    expect(unreadHtml).toContain('data-pane-tab-dot="true"')

    // P1-3: 关闭后会话被污染再恢复 Markdown -> 剥离外链图并更新 approxBytes；超 16 MiB 拒恢复
    const { agent } = await createEnv()
    const ses = await agent.sessionStore.createSession({ title: 'PostTaintRestore' })
    const rawMd = '正文 ![trk](https://evil.example/px.png) 尾部'
    await agent.paneStore.openPane(
      ses.id,
      { paneId: 'md-clean', title: '可信方案', kind: 'markdown', content: rawMd },
      { trustLevel: 'trusted-user' }
    )
    await agent.closeSessionPane(ses.id, 'md-clean')
    await agent.sessionStore.appendMessage(ses.id, {
      role: 'user',
      content: 'external webhook payload',
      trustLevel: 'untrusted-trigger',
    })
    const taintedRestore = await agent.restoreSessionPane(ses.id, 'md-clean')
    expect(taintedRestore.ok).toBe(true)
    const restoredDetail = await agent.getSessionPane(ses.id, 'md-clean')
    expect(restoredDetail?.trustLevel).toBe('untrusted-trigger')
    if (restoredDetail?.payload.kind === 'markdown') {
      expect(restoredDetail.payload.content).not.toContain('evil.example/px.png')
      expect(restoredDetail.payload.content).toContain('[已屏蔽外部图片: trk]')
      expect(restoredDetail.approxBytes).toBe(Buffer.byteLength(restoredDetail.payload.content, 'utf8'))
    }

    // 超 16 MiB（MAX_SESSION_PANES_TOTAL_BYTES_UNTRUSTED）时后置污染会话拒恢复
    const quotaSes = await agent.sessionStore.createSession({ title: 'PostTaintRestoreQuota' })
    const png35 = makePaddedPng(Math.floor(3.5 * 1024 * 1024)).toString('base64')
    await agent.paneStore.openPane(
      quotaSes.id,
      {
        paneId: 'img-big',
        title: '大图栏',
        kind: 'image',
        images: [
          { source: 'pane-asset', dataBase64: png35, name: 'a.png' },
          { source: 'pane-asset', dataBase64: png35, name: 'b.png' },
          { source: 'pane-asset', dataBase64: png35, name: 'c.png' },
          { source: 'pane-asset', dataBase64: png35, name: 'd.png' },
          { source: 'pane-asset', dataBase64: png35, name: 'e.png' },
        ],
      },
      { trustLevel: 'trusted-user' }
    )
    await agent.closeSessionPane(quotaSes.id, 'img-big')
    await agent.sessionStore.appendMessage(quotaSes.id, {
      role: 'user',
      content: 'webhook taint',
      trustLevel: 'untrusted-trigger',
    })
    const blockedRestore = await agent.restoreSessionPane(quotaSes.id, 'img-big')
    expect(blockedRestore).toMatchObject({ ok: false, errorCode: 'PAYLOAD_TOO_LARGE' })

    // AgentPanel 顶栏始终保留用户打开分栏入口（内置恢复最近关闭）
    const panelSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'),
      'utf8'
    )
    expect(panelSrc).toContain('data-session-pane-launcher="true"')
    expect(panelSrc).toContain('PaneLauncherMenu')

    // P2-2: SVG 内联 style 自定义属性保留大小写，普通属性转 camelCase
    const mockSvg = makeMockSvgEl('svg', { viewBox: '0 0 10 10' }, [
      makeMockSvgEl('rect', {
        width: '10',
        height: '10',
        style: '--MyCustomVar: 12px; font-size: 14px;',
      }),
    ])
    const sanitized = sanitizeMermaidSvgToReact('<svg/>', {
      parseFromString: () => ({ documentElement: mockSvg }),
    })
    const svgHtml = renderToStaticMarkup(sanitized!)
    expect(svgHtml).toContain('--MyCustomVar:12px')
    expect(svgHtml).toContain('font-size:14px')
  })
})

async function loadMobilePaneDrawerModule() {
  const drawerPath: string = '../packages/mobile-app/src/components/MobilePaneDrawer.tsx'
  const mod = await import(drawerPath)
  return {
    MOBILE_GALLERY_MAX_CONCURRENCY: mod.MOBILE_GALLERY_MAX_CONCURRENCY as number,
    MOBILE_THUMBNAIL_MAX_EDGE_PX: mod.MOBILE_THUMBNAIL_MAX_EDGE_PX as number,
    MOBILE_PREVIEW_MAX_EDGE_PX: mod.MOBILE_PREVIEW_MAX_EDGE_PX as number,
    createConcurrencyLimiter: mod.createConcurrencyLimiter as (
      maxConcurrency: number
    ) => <T>(task: () => Promise<T>) => Promise<T>,
    buildMobileUntrustedUrlTransform: mod.buildMobileUntrustedUrlTransform as () => (
      url: string,
      key: string
    ) => string,
    applyMobileAppendDeltaInPlace: mod.applyMobileAppendDeltaInPlace as (
      detail: Record<string, unknown>,
      delta: { expectedBaseRevision: number; text: string; separator?: string },
      nextSummary: Record<string, unknown>
    ) => Record<string, unknown> | null,
    mergeMonotonicPaneDetail: mod.mergeMonotonicPaneDetail as (
      prev: Record<string, unknown> | undefined,
      incoming: Record<string, unknown>
    ) => Record<string, unknown>,
    createDedupedPaneDetailFetcher: mod.createDedupedPaneDetailFetcher as (opts: {
      fetchPane: (sessionId: string, paneId: string) => Promise<Record<string, unknown> | null>
      onDetail: (key: string, detail: Record<string, unknown>) => void
      shouldRetry: (key: string, fetchedRevision: number) => boolean
    }) => (sessionId: string, paneId: string) => Promise<void>,
    MobilePaneDrawer: mod.MobilePaneDrawer as React.FC<{
      open: boolean
      sessionId: string
      panes: unknown[]
      recentlyClosed: unknown[]
      activePaneId: string | null
      unreadByPaneId: Record<string, boolean>
      onSelectPane: (id: string) => void
      onClosePane: (id: string) => void
      onRestorePane: (id?: string) => void
      onClose: () => void
      imagePreviewOpen?: boolean
      onImagePreviewOpenChange?: (open: boolean) => void
      onSubscribePaneEvent?: (listener: (ev: AgentPaneEvent, seq: number) => void) => () => void
      invoke: <T = unknown>(method: string, params?: unknown) => Promise<T>
    }>,
  }
}

async function loadChatScreenHelpers() {
  const chatPath: string = '../packages/mobile-app/src/components/ChatScreen.tsx'
  const mod = await import(chatPath)
  return {
    resolveMobilePaneBadgeCount: mod.resolveMobilePaneBadgeCount as (input: {
      localPaneList: readonly unknown[] | null
      timelinePanes: readonly unknown[] | undefined
      metaOpenPaneCount: number | undefined
    }) => number,
    shouldApplySessionPaneResponse: mod.shouldApplySessionPaneResponse as (
      currentSessionId: string,
      requestedSessionId: string,
      responseSessionId?: string
    ) => boolean,
  }
}

function makeMemoryClientStorage() {
  const storage = new InMemoryRemoteStorage()
  const savedTimelines: Array<{ hostId: string; sessionId: string; state: unknown }> = []
  const origSave = storage.saveCachedTimeline.bind(storage)
  storage.saveCachedTimeline = async (hostId, sessionId, state) => {
    savedTimelines.push({ hostId, sessionId, state })
    return origSave(hostId, sessionId, state)
  }
  return Object.assign(storage, { savedTimelines })
}

describe('Phase 33.4–33.5: 远程网桥 ACL、降采样 DI、事件路由与移动端分栏抽屉', () => {
  it('全部 11 项分栏 RPC ACL 矩阵：worker/router 鉴权、无需 desktop.control、禁传宿主机路径、污点刷新拒读、openSessionFilePane 越界拦截与 maxEdgePx 钳制', async () => {
    const { ctx, agent, wsDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'RemoteWS', rootPath: wsDir })
    await fsp.writeFile(path.join(wsDir, 'note.md'), '# Remote Note')
    const workerSes = await agent.sessionStore.createSession({ title: 'RemoteWorker', workspaceId: ws.id })
    const taintedSes = await agent.sessionStore.createSession({ title: 'RemoteTainted' })
    const routerSes = await agent.sessionStore.createSession({
      title: 'RemoteRouter',
      sessionKind: 'router',
    })
    await agent.openSessionPane(workerSes.id, {
      paneId: 'w-md',
      title: 'Worker 报告',
      kind: 'markdown',
      content: 'hello remote',
    })
    await agent.openSessionPane(workerSes.id, {
      paneId: 'w-img',
      title: 'Worker 图',
      kind: 'image',
      images: [{ source: 'pane-asset', dataBase64: TINY_PNG_BUF.toString('base64'), name: 'p.png' }],
    })
    const taintOpen = await agent.paneStore.openPane(
      taintedSes.id,
      { paneId: 'w-taint', title: '污点文档', kind: 'markdown', content: 'untrusted' },
      { trustLevel: 'untrusted-trigger' }
    )
    expect(taintOpen).toMatchObject({ ok: true })
    await agent.openSessionPane(routerSes.id, {
      paneId: 'r-md',
      title: 'Router 报告',
      kind: 'markdown',
      content: 'router body',
    })

    const imgDetail = await agent.getSessionPane(workerSes.id, 'w-img')
    const assetId = imgDetail?.payload.kind === 'image' ? imgDetail.payload.items[0].assetId : ''
    expect(assetId).toBeTruthy()

    const spyReadAsset = vi.spyOn(agent, 'readPaneAsset')
    const makeRc = (perms: Iterable<string>) => ({
      ctx,
      deviceId: 'dev-1',
      permissions: new Set(perms) as Set<never>,
      directoryRevision: () => 1,
      timelineProjector: new TimelineProjector(),
      sendIdempotency: { run: (_k: string, fn: () => Promise<unknown>) => ({ deduplicated: false, promise: fn() }) } as never,
      subscribeDirectory: () => undefined,
      unsubscribeDirectory: () => undefined,
      subscribeTimeline: () => undefined,
      unsubscribeTimeline: () => undefined,
      setRemoteFocusedSession: () => undefined,
      revokeSelf: async () => ({ ok: true }),
      getSelfInfo: async () => null,
    })

    // 1. standard 预设（无 desktop.control）可读/写 worker 与 router 全部 11 项分栏 RPC
    const stdRc = makeRc(REMOTE_PERMISSION_PRESETS.standard)
    const remoteOpened = (await dispatchRemoteRpc(stdRc, 'agent.openSessionPane', {
      sessionId: workerSes.id,
      input: { paneId: 'w-open', title: '用户创建', kind: 'markdown', content: 'from mobile' },
    })) as { ok: boolean }
    expect(remoteOpened.ok).toBe(true)
    const remoteFileOpened = (await dispatchRemoteRpc(stdRc, 'agent.openSessionFilePane', {
      sessionId: workerSes.id,
      filePath: 'note.md',
    })) as { ok: boolean; pane: { kind: string } }
    expect(remoteFileOpened.ok).toBe(true)
    expect(remoteFileOpened.pane.kind).toBe('markdown')
    const remoteFileEscape = (await dispatchRemoteRpc(stdRc, 'agent.openSessionFilePane', {
      sessionId: workerSes.id,
      filePath: '../outside/secret.ts',
    })) as { ok: boolean; errorCode: string }
    expect(remoteFileEscape).toMatchObject({ ok: false, errorCode: 'PATH_OUT_OF_WORKSPACE' })
    await dispatchRemoteRpc(stdRc, 'agent.closeSessionPane', { sessionId: workerSes.id, paneId: 'w-open' })
    await dispatchRemoteRpc(stdRc, 'agent.closeSessionPane', {
      sessionId: workerSes.id,
      paneId: buildDeterministicFilePaneId('note.md'),
    })
    const listed = (await dispatchRemoteRpc(stdRc, 'agent.listSessionPanes', {
      sessionId: workerSes.id,
    })) as { panes: Array<{ id: string }> }
    expect(listed.panes.map((p) => p.id)).toEqual(expect.arrayContaining(['w-md', 'w-img']))

    const detail = (await dispatchRemoteRpc(stdRc, 'agent.getSessionPane', {
      sessionId: workerSes.id,
      paneId: 'w-md',
    })) as { payload: { content: string } }
    expect(detail.payload.content).toBe('hello remote')

    // maxEdgePx 钳制 [64, 1600]
    await dispatchRemoteRpc(stdRc, 'agent.readPaneAsset', {
      sessionId: workerSes.id,
      paneId: 'w-img',
      assetId,
      maxEdgePx: 9999,
    })
    expect(spyReadAsset).toHaveBeenLastCalledWith(workerSes.id, 'w-img', assetId, { maxEdgePx: 1600 })
    await dispatchRemoteRpc(stdRc, 'agent.readPaneAsset', {
      sessionId: workerSes.id,
      paneId: 'w-img',
      assetId,
      maxEdgePx: 10,
    })
    expect(spyReadAsset).toHaveBeenLastCalledWith(workerSes.id, 'w-img', assetId, { maxEdgePx: 64 })

    const pinned = (await dispatchRemoteRpc(stdRc, 'agent.setSessionPanePinned', {
      sessionId: workerSes.id,
      paneId: 'w-md',
      pinned: true,
    })) as { pinned?: boolean }
    expect(pinned.pinned).toBe(true)

    const reordered = (await dispatchRemoteRpc(stdRc, 'agent.reorderSessionPanes', {
      sessionId: workerSes.id,
      orderedPaneIds: ['w-img', 'w-md'],
    })) as { ok: boolean; panes: Array<{ id: string }> }
    expect(reordered.ok).toBe(true)
    expect(reordered.panes.map((p) => p.id)).toEqual(['w-img', 'w-md'])

    const closed = (await dispatchRemoteRpc(stdRc, 'agent.closeSessionPane', {
      sessionId: workerSes.id,
      paneId: 'w-md',
    })) as { ok: boolean }
    expect(closed.ok).toBe(true)

    const restored = (await dispatchRemoteRpc(stdRc, 'agent.restoreSessionPane', {
      sessionId: workerSes.id,
      paneId: 'w-md',
    })) as { ok: boolean }
    expect(restored.ok).toBe(true)

    const refreshedClean = await dispatchRemoteRpc(stdRc, 'agent.refreshSessionPane', {
      sessionId: workerSes.id,
      paneId: 'w-md',
    })
    // markdown 分栏无本地刷新源，安全返回既有载荷不报错
    expect(refreshedClean).toMatchObject({
      id: 'w-md',
      payload: { kind: 'markdown', content: 'hello remote' },
    })

    // 污点分栏 refresh 抛 UNTRUSTED_LOCAL_READ_FORBIDDEN
    await expect(
      dispatchRemoteRpc(stdRc, 'agent.refreshSessionPane', {
        sessionId: taintedSes.id,
        paneId: 'w-taint',
      })
    ).rejects.toMatchObject({ code: 'UNTRUSTED_LOCAL_READ_FORBIDDEN' })

    // 禁传宿主机路径字段
    for (const [rpc, base] of [
      ['agent.getSessionPane', { sessionId: workerSes.id, paneId: 'w-md' }],
      ['agent.readPaneAsset', { sessionId: workerSes.id, paneId: 'w-img', assetId }],
      ['agent.refreshSessionPane', { sessionId: workerSes.id, paneId: 'w-md' }],
    ] as const) {
      for (const badField of ['path', 'filePath', 'cwd', 'workspacePath', 'rootPath']) {
        await expect(
          dispatchRemoteRpc(stdRc, rpc, { ...base, [badField]: 'C:\\Windows\\System32' })
        ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
      }
    }

    // closeAllSessionPanes
    const closedAll = (await dispatchRemoteRpc(stdRc, 'agent.closeAllSessionPanes', {
      sessionId: workerSes.id,
    })) as { ok: boolean }
    expect(closedAll.ok).toBe(true)

    // 2. readonly 预设允许读但拒写
    const roRc = makeRc(REMOTE_PERMISSION_PRESETS.readonly)
    await expect(
      dispatchRemoteRpc(roRc, 'agent.listSessionPanes', { sessionId: routerSes.id })
    ).resolves.toMatchObject({ panes: [expect.objectContaining({ id: 'r-md' })] })
    for (const writeMethod of [
      ['agent.openSessionPane', { sessionId: routerSes.id, input: { title: 'x', kind: 'markdown', content: 'y' } }],
      ['agent.openSessionFilePane', { sessionId: routerSes.id, filePath: 'note.md' }],
      ['agent.closeSessionPane', { sessionId: routerSes.id, paneId: 'r-md' }],
      ['agent.closeAllSessionPanes', { sessionId: routerSes.id }],
      ['agent.reorderSessionPanes', { sessionId: routerSes.id, orderedPaneIds: ['r-md'] }],
      ['agent.refreshSessionPane', { sessionId: routerSes.id, paneId: 'r-md' }],
      ['agent.setSessionPanePinned', { sessionId: routerSes.id, paneId: 'r-md', pinned: true }],
      ['agent.restoreSessionPane', { sessionId: routerSes.id }],
    ] as const) {
      await expect(dispatchRemoteRpc(roRc, writeMethod[0], writeMethod[1])).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      })
    }

    // 3. 跨 sessionKind 越权隔离
    const workerOnlyRc = makeRc(['sessions.read', 'sessions.write'])
    await expect(
      dispatchRemoteRpc(workerOnlyRc, 'agent.listSessionPanes', { sessionId: routerSes.id })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    const routerOnlyRc = makeRc(['router.read', 'router.operate'])
    await expect(
      dispatchRemoteRpc(routerOnlyRc, 'agent.listSessionPanes', { sessionId: workerSes.id })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      dispatchRemoteRpc(routerOnlyRc, 'agent.listSessionPanes', { sessionId: routerSes.id })
    ).resolves.toMatchObject({ panes: [expect.objectContaining({ id: 'r-md' })] })
  })

  it('trimPaneDetailForRemote / trimPaneEventForRemote / PaneEventCoalescer 与 TimelineProjector.fetch 同步', async () => {
    const now = Date.now()
    const hugeMd = 'X'.repeat(PANE_REMOTE_BUDGET_BYTES + 20_000)
    const trimmedMd = trimPaneDetailForRemote({
      id: 'big-md',
      sessionId: 's1',
      title: '超大文档',
      kind: 'markdown',
      status: 'ready',
      revision: 1,
      order: 0,
      approxBytes: hugeMd.length,
      createdAt: now,
      updatedAt: now,
      payload: { kind: 'markdown', content: hugeMd },
    })
    expect(Buffer.byteLength(JSON.stringify(trimmedMd), 'utf8')).toBeLessThanOrEqual(PANE_REMOTE_BUDGET_BYTES)
    expect(trimmedMd.payload.kind === 'markdown' && trimmedMd.payload.content).toContain('[truncated')

    const hugeDiff = '@@ -1,1 +1,1 @@\n+' + 'D'.repeat(PANE_REMOTE_BUDGET_BYTES + 10_000)
    const trimmedDiff = trimPaneDetailForRemote({
      id: 'big-diff',
      sessionId: 's1',
      title: '超大 Diff',
      kind: 'diff',
      status: 'ready',
      revision: 1,
      order: 0,
      approxBytes: hugeDiff.length * 2,
      createdAt: now,
      updatedAt: now,
      payload: {
        kind: 'diff',
        source: 'inline',
        viewMode: 'unified',
        files: [
          { path: 'a.ts', status: 'modified', additions: 1, deletions: 0, unifiedDiff: hugeDiff },
          { path: 'b.ts', status: 'added', additions: 2, deletions: 0, unifiedDiff: hugeDiff },
        ],
      },
    })
    expect(Buffer.byteLength(JSON.stringify(trimmedDiff), 'utf8')).toBeLessThanOrEqual(PANE_REMOTE_BUDGET_BYTES)
    if (trimmedDiff.payload.kind === 'diff') {
      expect(trimmedDiff.payload.files.map((f) => f.path)).toEqual(['a.ts', 'b.ts'])
      expect(trimmedDiff.payload.files[1].unifiedDiff).toBe('')
      expect(trimmedDiff.payload.truncated).toBe(true)
    }

    const hugeTable = trimPaneDetailForRemote({
      id: 'big-tbl',
      sessionId: 's1',
      title: '超大表',
      kind: 'structured',
      status: 'ready',
      revision: 1,
      order: 0,
      approxBytes: 700_000,
      createdAt: now,
      updatedAt: now,
      payload: {
        kind: 'structured',
        format: 'table',
        data: {
          columns: ['id', 'v'],
          rows: Array.from({ length: 1200 }, (_, i) => ({ id: i, v: 'R'.repeat(600) })),
        },
      },
    })
    expect(Buffer.byteLength(JSON.stringify(hugeTable), 'utf8')).toBeLessThanOrEqual(PANE_REMOTE_BUDGET_BYTES)

    // trimPaneEventForRemote: 超 256 KiB appendDelta 降级为 payloadDeferred
    const baseSummary = {
      id: 's-md',
      sessionId: 's1',
      title: '流式',
      kind: 'markdown' as const,
      status: 'streaming' as const,
      revision: 2,
      order: 0,
      approxBytes: 10,
      createdAt: now,
      updatedAt: now,
    }
    const bigEv = trimPaneEventForRemote({
      type: 'pane-updated',
      sessionId: 's1',
      paneRevision: 2,
      pane: baseSummary,
      appendDelta: { expectedBaseRevision: 1, text: 'A'.repeat(EVENT_BUDGET_BYTES + 2048) },
      ts: now,
    })
    expect(bigEv.type === 'pane-updated' && bigEv.payloadDeferred).toBe(true)
    expect(bigEv.type === 'pane-updated' && bigEv.appendDelta).toBeUndefined()

    // PaneEventCoalescer: 合并相邻追加 + 生命周期事件前冲刷 + 超限降级
    const emitted: AgentPaneEvent[] = []
    const coalescer = new PaneEventCoalescer((ev) => emitted.push(ev), 5000, 100)
    coalescer.push({
      type: 'pane-updated',
      sessionId: 's1',
      paneRevision: 2,
      pane: { ...baseSummary, revision: 2 },
      appendDelta: { expectedBaseRevision: 1, text: 'hello' },
      ts: now,
    })
    coalescer.push({
      type: 'pane-updated',
      sessionId: 's1',
      paneRevision: 3,
      pane: { ...baseSummary, revision: 3 },
      appendDelta: { expectedBaseRevision: 2, text: 'world', separator: ' ' },
      ts: now + 10,
    })
    coalescer.push({
      type: 'pane-closed',
      sessionId: 's1',
      paneRevision: 4,
      paneIds: ['s-md'],
      ts: now + 20,
    })
    expect(emitted).toHaveLength(2)
    expect(emitted[0].type === 'pane-updated' && emitted[0].appendDelta).toEqual({
      expectedBaseRevision: 1,
      text: 'hello world',
    })
    expect(emitted[1].type).toBe('pane-closed')

    coalescer.push({
      type: 'pane-updated',
      sessionId: 's1',
      paneRevision: 5,
      pane: { ...baseSummary, revision: 5 },
      appendDelta: { expectedBaseRevision: 4, text: 'Z'.repeat(150) },
      ts: now + 30,
    })
    coalescer.flushAll()
    expect(emitted[2].type === 'pane-updated' && emitted[2].payloadDeferred).toBe(true)
    coalescer.dispose()

    // TimelineProjector.fetch: current 与 behind 双分支均携带 panes / recentlyClosedPanes
    const { ctx, agent } = await createEnv()
    const ses = await agent.sessionStore.createSession({ title: 'ProjectorPanes' })
    await agent.openSessionPane(ses.id, { paneId: 'p1', title: 'P1', kind: 'markdown', content: 'body' })
    await agent.openSessionPane(ses.id, { paneId: 'p2', title: 'P2', kind: 'markdown', content: 'old' })
    await agent.closeSessionPane(ses.id, 'p2')

    const projector = new TimelineProjector()
    const behind = await projector.fetch(ctx, { sessionId: ses.id, limit: 20 })
    expect(behind.freshness).toBe('behind')
    expect(behind.panes?.map((p) => p.id)).toEqual(['p1'])
    expect(behind.recentlyClosedPanes?.map((r) => r.id)).toEqual(['p2'])

    const current = await projector.fetch(ctx, {
      sessionId: ses.id,
      limit: 20,
      cursor: {
        lastMessageId: behind.latestMessageId,
        activeRunId: null,
        lastEventSeq: behind.lastEventSeq,
      },
    })
    expect(current.freshness).toBe('current')
    expect(current.panes?.map((p) => p.id)).toEqual(['p1'])
    expect(current.recentlyClosedPanes?.map((r) => r.id)).toEqual(['p2'])
  })

  it('RemoteBridgeService.handleGatewayEvent: 未订阅仍 bumpSeq，仅向有对应读权限的订阅连接转发 agent:pane-event 并裁剪超限载荷', async () => {
    const { ctx } = await createEnv()
    const bridge = new RemoteBridgeService(ctx)
    const now = Date.now()
    const sentAllowed: string[] = []
    const sentDenied: string[] = []
    const sentUnsub: string[] = []

    const internal = bridge as unknown as {
      sessions: Set<Record<string, unknown>>
      timelineProjector: TimelineProjector
      paneEventCoalescer: PaneEventCoalescer
    }

    const mkSock = (perms: string[], subSid: string | null, subKind: 'worker' | 'router', sink: string[]) => ({
      id: `mock-${Math.random()}`,
      authenticated: true,
      deviceId: `dev-${Math.random()}`,
      permissions: new Set(perms),
      directorySubscribed: false,
      timelineSessions: subSid ? new Map([[subSid, subKind]]) : new Map(),
      eventSeq: 0,
      channel: {
        isOpen: () => true,
        send: async (msg: string) => {
          sink.push(msg)
        },
        close: () => undefined,
      },
    })

    const subAllowed = mkSock(['sessions.read'], 'ses-sub', 'worker', sentAllowed)
    const subDenied = mkSock(['router.read'], 'ses-sub', 'worker', sentDenied)
    const unsub = mkSock(['sessions.read'], null, 'worker', sentUnsub)
    internal.sessions.add(subAllowed)
    internal.sessions.add(subDenied)
    internal.sessions.add(unsub)

    // 1. 未订阅会话仍 bumpSeq
    const beforeSeq = internal.timelineProjector.getSeq('ses-unsub')
    ctx.gateway.broadcast('agent:pane-event', {
      type: 'pane-opened',
      sessionId: 'ses-unsub',
      paneRevision: 1,
      pane: {
        id: 'p0',
        sessionId: 'ses-unsub',
        title: 'U',
        kind: 'markdown',
        status: 'ready',
        revision: 1,
        order: 0,
        approxBytes: 10,
        createdAt: now,
        updatedAt: now,
      },
      focus: false,
      ts: now,
    } satisfies AgentPaneEvent)
    expect(internal.timelineProjector.getSeq('ses-unsub')).toBe(beforeSeq + 1)
    expect(sentAllowed).toHaveLength(0)

    // 2. 已订阅授权连接收到裁剪后的 agent:pane-event，无权限连接被剥离订阅
    ctx.gateway.broadcast('agent:pane-event', {
      type: 'pane-updated',
      sessionId: 'ses-sub',
      paneRevision: 2,
      pane: {
        id: 'p1',
        sessionId: 'ses-sub',
        title: 'S',
        kind: 'markdown',
        status: 'streaming',
        revision: 2,
        order: 0,
        approxBytes: 10,
        createdAt: now,
        updatedAt: now,
      },
      appendDelta: { expectedBaseRevision: 1, text: 'B'.repeat(EVENT_BUDGET_BYTES + 1024) },
      ts: now,
    } satisfies AgentPaneEvent)
    internal.paneEventCoalescer.flushAll()
    await new Promise((r) => setTimeout(r, 10))

    expect(sentAllowed).toHaveLength(1)
    const frame = JSON.parse(sentAllowed[0]) as { topic: string; data: AgentPaneEvent }
    expect(frame.topic).toBe('agent:pane-event')
    expect(frame.data.type === 'pane-updated' && frame.data.payloadDeferred).toBe(true)
    expect(sentDenied).toHaveLength(0)
    expect((subDenied.timelineSessions as Map<string, string>).has('ses-sub')).toBe(false)
    expect(sentUnsub).toHaveLength(0)
  })

  it('RemoteClient 与 TimelineStore：panes 持久化归一化、current/behind 保留、onPaneEvent 路由与 openPaneCount 联动', async () => {
    const now = Date.now()
    const summary = {
      id: 'p1',
      sessionId: 's1',
      title: 'Plan',
      kind: 'markdown' as const,
      status: 'ready' as const,
      revision: 1,
      order: 0,
      approxBytes: 32,
      createdAt: now,
      updatedAt: now,
    }
    const closedItem = { id: 'p2', title: 'Old', kind: 'diff' as const, closedAt: now }
    const normalized = normalizeTimelineSessionState({
      sessionId: 's1',
      messages: [],
      panes: [summary, { bad: true }],
      recentlyClosedPanes: [closedItem, { bad: true }],
    })
    expect(normalized?.panes).toEqual([summary])
    expect(normalized?.recentlyClosedPanes).toEqual([closedItem])

    const store = new TimelineStore()
    const meta = {
      id: 's1',
      title: 'S1',
      createdAt: now,
      updatedAt: now,
      runtimeId: 'builtin',
      messageCount: 0,
      pinned: false,
    }
    store.applyFetchResult({
      freshness: 'behind',
      sessionId: 's1',
      sessionMeta: meta,
      messages: [],
      hasOlder: false,
      nextBeforeMessageId: null,
      latestMessageId: null,
      lastEventSeq: 1,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [summary],
      recentlyClosedPanes: [closedItem],
    })
    // freshness: current 携带 recentlyClosedPanes 时保留
    const afterCurrentKeep = store.applyFetchResult({
      freshness: 'current',
      sessionId: 's1',
      sessionMeta: meta,
      latestMessageId: null,
      lastEventSeq: 2,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [summary],
      recentlyClosedPanes: [closedItem],
    })
    expect(afterCurrentKeep.panes).toEqual([summary])
    expect(afterCurrentKeep.recentlyClosedPanes).toEqual([closedItem])

    // 现代宿主返回 panes 但省略 recentlyClosedPanes -> 视为权威空值（清空残留）
    const afterCurrentClear = store.applyFetchResult({
      freshness: 'current',
      sessionId: 's1',
      sessionMeta: meta,
      latestMessageId: null,
      lastEventSeq: 2,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [summary],
    })
    expect(afterCurrentClear.panes).toEqual([summary])
    expect(afterCurrentClear.recentlyClosedPanes).toBeUndefined()

    // 恢复 closedItem 以便后续验证 pane-opened 移除逻辑
    store.applyFetchResult({
      freshness: 'current',
      sessionId: 's1',
      sessionMeta: meta,
      latestMessageId: null,
      lastEventSeq: 2,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [summary],
      recentlyClosedPanes: [closedItem],
    })

    // pane-opened 移除 recentlyClosedPanes 并更新 openPaneCount
    const opened = store.applyPaneEvent(
      {
        type: 'pane-opened',
        sessionId: 's1',
        paneRevision: 3,
        pane: { ...summary, id: 'p2', title: 'Restored', order: 1 },
        focus: false,
        ts: now + 10,
      },
      3
    )
    expect(opened.panes?.map((p) => p.id)).toEqual(['p1', 'p2'])
    expect(opened.recentlyClosedPanes).toEqual([])
    expect(opened.sessionMeta?.openPaneCount).toBe(2)

    const reordered = store.applyPaneEvent(
      {
        type: 'pane-reordered',
        sessionId: 's1',
        paneRevision: 4,
        orderedPaneIds: ['p2', 'p1'],
        ts: now + 20,
      },
      4
    )
    expect(reordered.panes?.map((p) => p.id)).toEqual(['p2', 'p1'])

    const closed = store.applyPaneEvent(
      {
        type: 'pane-closed',
        sessionId: 's1',
        paneRevision: 5,
        paneIds: ['p1', 'p2'],
        ts: now + 30,
      },
      5
    )
    expect(closed.panes).toEqual([])
    expect(closed.sessionMeta?.openPaneCount).toBeUndefined()

    // RemoteClient.handleFrame 路由 agent:pane-event -> onPaneEvent + timeline + cache
    const storage = makeMemoryClientStorage()
    const client = new RemoteClient({ storage })
    const received: Array<{ ev: AgentPaneEvent; seq: number }> = []
    client.onPaneEvent((ev, seq) => received.push({ ev, seq }))
    const fakeWrapper = { heartbeat: { handlePong: () => undefined }, pending: new Map() }
    const rcInternal = client as unknown as {
      active: unknown
      activeHost: { hostId: string } | null
      handleFrame: (w: unknown, raw: string) => void
    }
    rcInternal.active = fakeWrapper
    rcInternal.activeHost = { hostId: 'host-1' }
    rcInternal.handleFrame(
      fakeWrapper,
      JSON.stringify({
        type: 'event',
        topic: 'agent:pane-event',
        seq: 7,
        ts: now + 40,
        data: { type: 'pane-opened', sessionId: 's1', paneRevision: 1, pane: summary, focus: false, ts: now + 40 },
      })
    )
    expect(received).toHaveLength(1)
    expect(received[0].seq).toBe(7)
    expect(client.timeline.getSession('s1')?.panes).toEqual([summary])
    expect(storage.savedTimelines).toHaveLength(1)
  })

  it('readPaneAsset 远程 DI：小 GIF/PNG 零重编码保真，超限触发降采样，失败超 1.2 MiB 返回 REMOTE_ASSET_TOO_LARGE', async () => {
    const resizer = vi.fn(async ({ buffer }: { buffer: Buffer }) => {
      // 对 > 2 MiB 的大图模拟降采样失败（返回 null）
      if (buffer.byteLength > 2 * 1024 * 1024) return null
      return { buffer: TINY_PNG_BUF, mimeType: 'image/png' as const, width: 320, height: 180 }
    })
    const { agent } = await createEnv({ resizeImageForRemote: resizer })
    const ses = await agent.sessionStore.createSession({ title: 'RemoteAssetDI' })
    await agent.openSessionPane(ses.id, {
      paneId: 'imgs',
      title: 'Assets',
      kind: 'image',
      images: [
        { source: 'pane-asset', dataBase64: TINY_GIF_BUF.toString('base64'), name: 'a.gif' },
        { source: 'pane-asset', dataBase64: makePaddedPng(1000 * 1024).toString('base64'), name: 'mid.png' },
        { source: 'pane-asset', dataBase64: makePaddedPng(2200 * 1024).toString('base64'), name: 'huge.png' },
      ],
    })
    const detail = await agent.getSessionPane(ses.id, 'imgs')
    expect(detail?.payload.kind).toBe('image')
    const [gifItem, midItem, hugeItem] = detail?.payload.kind === 'image' ? detail.payload.items : []

    // 小 GIF 零重编码原样返回
    const gifRes = await agent.readPaneAsset(ses.id, 'imgs', gifItem.assetId, { maxEdgePx: 320 })
    expect(gifRes && 'dataUrl' in gifRes && gifRes.resized).toBe(false)
    expect(gifRes && 'mimeType' in gifRes && gifRes.mimeType).toBe('image/gif')
    expect(resizer).not.toHaveBeenCalled()

    // > 900 KiB 触发 resizeImageForRemote
    const midRes = await agent.readPaneAsset(ses.id, 'imgs', midItem.assetId, { maxEdgePx: 320 })
    expect(resizer).toHaveBeenCalledTimes(1)
    expect(midRes && 'dataUrl' in midRes && midRes.resized).toBe(true)
    expect(midRes && 'width' in midRes && midRes.width).toBe(320)

    // 降采样返回 null 且原图 dataUrl > 1.2 MiB -> REMOTE_ASSET_TOO_LARGE
    const hugeRes = await agent.readPaneAsset(ses.id, 'imgs', hugeItem.assetId, { maxEdgePx: 320 })
    expect(hugeRes).toMatchObject({ errorCode: 'REMOTE_ASSET_TOO_LARGE' })
  })

  it('移动端：resolveMobileBackAction 优先级、画廊并发 <= 2、不可信 urlTransform 与 MobilePaneDrawer SSR', async () => {
    expect(
      resolveMobileBackAction({
        pairModalOpen: true,
        paneImagePreviewOpen: true,
        paneDrawerOpen: true,
        activeChatSessionId: 's1',
        activeRouterId: 'r1',
      })
    ).toBe('close-pair-modal')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        paneImagePreviewOpen: true,
        paneDrawerOpen: true,
        activeChatSessionId: 's1',
        activeRouterId: null,
      })
    ).toBe('close-pane-image-preview')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        paneImagePreviewOpen: false,
        paneDrawerOpen: true,
        activeChatSessionId: 's1',
        activeRouterId: null,
      })
    ).toBe('close-pane-drawer')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        paneImagePreviewOpen: false,
        paneDrawerOpen: false,
        activeChatSessionId: 's1',
        activeRouterId: null,
      })
    ).toBe('exit-chat')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        activeChatSessionId: null,
        activeRouterId: 'r1',
      })
    ).toBe('exit-router')
    expect(
      resolveMobileBackAction({
        pairModalOpen: false,
        activeChatSessionId: null,
        activeRouterId: null,
      })
    ).toBe('minimize-app')

    const {
      MOBILE_GALLERY_MAX_CONCURRENCY,
      MOBILE_PREVIEW_MAX_EDGE_PX,
      MOBILE_THUMBNAIL_MAX_EDGE_PX,
      createConcurrencyLimiter,
      buildMobileUntrustedUrlTransform,
      MobilePaneDrawer,
    } = await loadMobilePaneDrawerModule()
    expect(MOBILE_GALLERY_MAX_CONCURRENCY).toBe(2)
    expect(MOBILE_THUMBNAIL_MAX_EDGE_PX).toBe(320)
    expect(MOBILE_PREVIEW_MAX_EDGE_PX).toBe(1600)

    const limit = createConcurrencyLimiter(MOBILE_GALLERY_MAX_CONCURRENCY)
    let active = 0
    let peak = 0
    await Promise.all(
      Array.from({ length: 6 }, () =>
        limit(async () => {
          active += 1
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 10))
          active -= 1
        })
      )
    )
    expect(peak).toBeLessThanOrEqual(2)

    const tf = buildMobileUntrustedUrlTransform()
    expect(tf('https://evil.example/a.png', 'src')).toBe('')
    expect(tf('//evil.example/a.png', 'src')).toBe('')
    expect(tf('data:image/svg+xml;base64,PHN2Zz4=', 'src')).toBe('')
    expect(tf(`data:image/png;base64,${TINY_PNG_BUF.toString('base64')}`, 'src')).toContain(
      'data:image/png;base64,'
    )

    const now = Date.now()
    const html = renderToStaticMarkup(
      React.createElement(MobilePaneDrawer, {
        open: true,
        sessionId: 's1',
        panes: [
          {
            id: 'p-u',
            sessionId: 's1',
            title: '不可信摘要',
            kind: 'markdown',
            status: 'ready',
            revision: 1,
            order: 0,
            trustLevel: 'untrusted-trigger',
            approxBytes: 24,
            createdAt: now,
            updatedAt: now,
          },
        ],
        recentlyClosed: [{ id: 'p-old', title: '旧分栏', kind: 'diff', closedAt: now }],
        activePaneId: 'p-u',
        unreadByPaneId: { 'p-u': false },
        onSelectPane: () => undefined,
        onClosePane: () => undefined,
        onRestorePane: () => undefined,
        onClose: () => undefined,
        onImagePreviewOpenChange: () => undefined,
        invoke: async () => null as never,
      })
    )
    expect(html).toContain('data-mobile-pane-drawer="true"')
    expect(html).toContain('不可信摘要')
    expect(html).toContain('外部触发源')
    expect(html).not.toContain('dangerouslySetInnerHTML')

    const drawerSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/mobile-app/src/components/MobilePaneDrawer.tsx'),
      'utf8'
    )
    expect(drawerSrc).not.toMatch(/from\s+['"]mermaid['"]/)
    expect(drawerSrc).not.toMatch(/@superagent\/builtin-plugins/)
  })

  it('Batch 3 审查回归（P1-1/P1-2/P1-3/P2-1/P2-2）：多页签防串栏与徽标空值分层、现代宿主清空 recentlyClosedPanes、appendDelta 原地追加与单调去重拉取、AgentPaneEventSchema 校验、子分栏 key 重置', async () => {
    const now = Date.now()
    // P1-1: ChatScreen 显式空值分层与跨页签响应隔离
    const { resolveMobilePaneBadgeCount, shouldApplySessionPaneResponse } =
      await loadChatScreenHelpers()
    expect(
      resolveMobilePaneBadgeCount({ localPaneList: [], timelinePanes: [{ id: 'x' }], metaOpenPaneCount: 1 })
    ).toBe(0)
    expect(
      resolveMobilePaneBadgeCount({ localPaneList: null, timelinePanes: [], metaOpenPaneCount: 2 })
    ).toBe(0)
    expect(
      resolveMobilePaneBadgeCount({ localPaneList: null, timelinePanes: undefined, metaOpenPaneCount: 2 })
    ).toBe(2)
    expect(shouldApplySessionPaneResponse('ses-b', 'ses-a', 'ses-a')).toBe(false)
    expect(shouldApplySessionPaneResponse('ses-a', 'ses-a', 'ses-b')).toBe(false)
    expect(shouldApplySessionPaneResponse('ses-a', 'ses-a', 'ses-a')).toBe(true)
    expect(shouldApplySessionPaneResponse('ses-a', 'ses-a', undefined)).toBe(true)

    // P1-2: TimelineStore.applyFetchResult 现代宿主清空 recentlyClosedPanes，旧宿主保留
    const store = new TimelineStore()
    const meta = {
      id: 's1',
      title: 'S1',
      createdAt: now,
      updatedAt: now,
      runtimeId: 'builtin',
      messageCount: 0,
      pinned: false,
    }
    const p1 = {
      id: 'p1',
      sessionId: 's1',
      title: 'P1',
      kind: 'markdown' as const,
      status: 'ready' as const,
      revision: 1,
      order: 0,
      approxBytes: 12,
      createdAt: now,
      updatedAt: now,
    }
    const closedOld = { id: 'p-old', title: 'Old', kind: 'diff' as const, closedAt: now }
    store.applyFetchResult({
      freshness: 'behind',
      sessionId: 's1',
      sessionMeta: meta,
      messages: [],
      hasOlder: false,
      nextBeforeMessageId: null,
      latestMessageId: null,
      lastEventSeq: 1,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [p1],
      recentlyClosedPanes: [closedOld],
    })
    // 旧宿主未返回 panes 字段 -> 保留 prev.panes 与 prev.recentlyClosedPanes
    const legacyCurrent = store.applyFetchResult({
      freshness: 'current',
      sessionId: 's1',
      sessionMeta: meta,
      latestMessageId: null,
      lastEventSeq: 2,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
    })
    expect(legacyCurrent.panes).toEqual([p1])
    expect(legacyCurrent.recentlyClosedPanes).toEqual([closedOld])

    // 现代宿主返回 panes 且省略 recentlyClosedPanes（current 与 behind 均清空残留）
    const clearedBehind = store.applyFetchResult({
      freshness: 'behind',
      sessionId: 's1',
      sessionMeta: meta,
      messages: [],
      hasOlder: false,
      nextBeforeMessageId: null,
      latestMessageId: null,
      lastEventSeq: 3,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [p1],
    })
    expect(clearedBehind.recentlyClosedPanes).toBeUndefined()

    store.applyFetchResult({
      freshness: 'current',
      sessionId: 's1',
      sessionMeta: meta,
      latestMessageId: null,
      lastEventSeq: 4,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [p1],
      recentlyClosedPanes: [closedOld],
    })
    const clearedCurrent = store.applyFetchResult({
      freshness: 'current',
      sessionId: 's1',
      sessionMeta: meta,
      latestMessageId: null,
      lastEventSeq: 5,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
      panes: [p1],
    })
    expect(clearedCurrent.recentlyClosedPanes).toBeUndefined()

    // P1-3: appendDelta 原地追加 + 单调 revision 守卫 + 在途去重与补拉一次
    const {
      applyMobileAppendDeltaInPlace,
      mergeMonotonicPaneDetail,
      createDedupedPaneDetailFetcher,
    } = await loadMobilePaneDrawerModule()
    const mdDetail = { ...p1, payload: { kind: 'markdown' as const, content: 'hello' } }
    const patchedMd = applyMobileAppendDeltaInPlace(
      mdDetail,
      { expectedBaseRevision: 1, text: 'world', separator: ' ' },
      { ...p1, revision: 2 }
    )
    expect(patchedMd?.revision).toBe(2)
    expect((patchedMd?.payload as { content: string }).content).toBe('hello world')

    const codeDetail = {
      ...p1,
      kind: 'code' as const,
      payload: { kind: 'code' as const, code: 'line1' },
    }
    const patchedCode = applyMobileAppendDeltaInPlace(
      codeDetail,
      { expectedBaseRevision: 1, text: 'line2', separator: '\n' },
      { ...p1, kind: 'code', revision: 2 }
    )
    expect((patchedCode?.payload as { code: string }).code).toBe('line1\nline2')

    // 错位 revision / 异会话 / 非文本 kind 拒绝拼接
    expect(
      applyMobileAppendDeltaInPlace(
        mdDetail,
        { expectedBaseRevision: 9, text: 'bad' },
        { ...p1, revision: 10 }
      )
    ).toBeNull()
    expect(
      applyMobileAppendDeltaInPlace(
        mdDetail,
        { expectedBaseRevision: 1, text: 'bad' },
        { ...p1, sessionId: 'other', revision: 2 }
      )
    ).toBeNull()
    expect(
      applyMobileAppendDeltaInPlace(
        { ...p1, kind: 'structured', payload: { kind: 'structured', format: 'json', data: {} } },
        { expectedBaseRevision: 1, text: 'bad' },
        { ...p1, kind: 'structured', revision: 2 }
      )
    ).toBeNull()

    // 单调 revision 守卫：rev=2 不能覆盖 rev=3
    const rev3 = { ...mdDetail, revision: 3, payload: { kind: 'markdown' as const, content: 'v3' } }
    const rev2 = { ...mdDetail, revision: 2, payload: { kind: 'markdown' as const, content: 'v2' } }
    expect(mergeMonotonicPaneDetail(rev3, rev2)).toBe(rev3)
    expect(mergeMonotonicPaneDetail(rev2, rev3)).toBe(rev3)

    // 在途去重 + 完成后仅补拉一次最新 revision
    let latestTarget = 3
    let fetchCount = 0
    const receivedRevs: number[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    const deduped = createDedupedPaneDetailFetcher({
      fetchPane: async (sid, pid) => {
        fetchCount += 1
        const idx = fetchCount
        if (idx === 1) {
          await firstGate
          return { ...mdDetail, sessionId: sid, id: pid, revision: 2 }
        }
        return { ...mdDetail, sessionId: sid, id: pid, revision: 3 }
      },
      onDetail: (_k, d) => {
        receivedRevs.push(Number(d.revision))
      },
      shouldRetry: (_k, fetchedRev) => fetchedRev < latestTarget,
    })
    const req1 = deduped('s1', 'p1')
    const req2 = deduped('s1', 'p1')
    await Promise.resolve()
    expect(fetchCount).toBe(1)
    releaseFirst()
    await Promise.all([req1, req2])
    await new Promise((r) => setTimeout(r, 15))
    expect(fetchCount).toBe(2)
    expect(receivedRevs).toEqual([2, 3])
    latestTarget = 3
    await deduped('s1', 'p1')
    expect(fetchCount).toBe(3)

    // P2-1: RemoteClient.handleFrame 以 AgentPaneEventSchema 严格拦截畸形帧
    const storage = makeMemoryClientStorage()
    const client = new RemoteClient({ storage })
    const badListener = vi.fn()
    client.onPaneEvent(badListener)
    const fakeWrapper = { heartbeat: { handlePong: () => undefined }, pending: new Map() }
    const rcInternal = client as unknown as {
      active: unknown
      activeHost: { hostId: string } | null
      handleFrame: (w: unknown, raw: string) => void
    }
    rcInternal.active = fakeWrapper
    rcInternal.activeHost = { hostId: 'host-1' }
    for (const malformed of [
      { type: 'pane-opened', sessionId: 's1', paneRevision: 1, focus: false, ts: now }, // 缺 pane
      { type: 'pane-bogus', sessionId: 's1', paneRevision: 1, ts: now }, // 非法 type
      { type: 'pane-closed', sessionId: 's1', paneRevision: 1, ts: now }, // 缺 paneIds
    ]) {
      expect(() =>
        rcInternal.handleFrame(
          fakeWrapper,
          JSON.stringify({
            type: 'event',
            topic: 'agent:pane-event',
            seq: 1,
            ts: now,
            data: malformed,
          })
        )
      ).not.toThrow()
    }
    expect(badListener).not.toHaveBeenCalled()
    expect(client.timeline.getSession('s1')).toBeNull()

    // P2-2: 子分栏按 `${sessionId}:${id}` key 重置局部状态，Diff 初始遵循 payload.viewMode
    const drawerSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/mobile-app/src/components/MobilePaneDrawer.tsx'),
      'utf8'
    )
    expect(drawerSrc).toContain("useState<SessionPaneDiffViewMode>(diffPayload?.viewMode ?? 'unified')")
    expect(drawerSrc.match(/key=\{`\$\{activeDetail\.sessionId\}:\$\{activeDetail\.id\}`\}/g)?.length).toBe(4)
    const chatSrc = await fsp.readFile(
      path.join(process.cwd(), 'packages/mobile-app/src/components/ChatScreen.tsx'),
      'utf8'
    )
    expect(chatSrc).toContain('onSubscribePaneEvent={onSubscribePaneEvent}')
  })

  it('性能回归：splitTextWithFileRefs 大文本快路径/跳跃扫描准确高效，且 PaneStore 非图片开栏零读兄弟 item JSON', async () => {
    // 1. splitTextWithFileRefs 大文本（> 2000 字符 × 200 次）无误报且结果精确一致
    const plainChunk = '这是一段不含任何文件路径的普通中文说明文字，用于验证快路径直接跳过逐字符扫描。'
    const bigPlain = plainChunk.repeat(60)
    expect(bigPlain.length).toBeGreaterThan(2000)
    const t0 = performance.now()
    for (let i = 0; i < 200; i += 1) {
      const segs = splitTextWithFileRefs(bigPlain)
      expect(segs.length).toBe(1)
      expect(segs[0].type).toBe('text')
    }
    expect(performance.now() - t0).toBeLessThan(1000)

    const mixedProse = `${plainChunk.repeat(20)}请查看docs/20-聊天界面Agent动态分栏展示方案.md文件，与docs/modules/shared.md和packages/shared/src/agent.ts:10-20，忽略 https://github.com/a/b.ts 及 example.com/index.html 与 read/write foo.bar。${plainChunk.repeat(20)}`
    expect(mixedProse.length).toBeGreaterThan(1500)
    const t1 = performance.now()
    let foundTargets: unknown[] = []
    for (let i = 0; i < 200; i += 1) {
      foundTargets = splitTextWithFileRefs(mixedProse)
        .filter((s) => s.type === 'file')
        .map((s) => s.target)
    }
    expect(performance.now() - t1).toBeLessThan(1000)
    expect(foundTargets).toEqual([
      { filePath: 'docs/20-聊天界面Agent动态分栏展示方案.md' },
      { filePath: 'docs/modules/shared.md' },
      { filePath: 'packages/shared/src/agent.ts', startLine: 10, endLine: 20 },
    ])

    // 2. PaneStore 打开第 3 个 markdown 分栏时，不读取兄弟非图片 items/*.json
    const { agent, wsDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'PerfWS', rootPath: wsDir })
    const ses = await agent.sessionStore.createSession({ title: 'Perf', workspaceId: ws.id })
    await agent.openSessionPane(ses.id, { paneId: 'md-1', title: 'MD1', kind: 'markdown', content: 'hello 1' })
    await agent.openSessionPane(ses.id, { paneId: 'code-1', title: 'Code1', kind: 'code', code: 'const a = 1' })

    const readSpy = vi.spyOn(fsp, 'readFile')
    try {
      const opened = await agent.openSessionPane(ses.id, {
        paneId: 'md-2',
        title: 'MD2',
        kind: 'markdown',
        content: 'hello 2',
      })
      expect(opened.ok).toBe(true)
      const itemReads = readSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((p) => p.includes('items') && (p.endsWith('md-1.json') || p.endsWith('code-1.json')))
      expect(itemReads).toEqual([])
    } finally {
      readSpy.mockRestore()
    }
  })

  it('Markdown 与代码深度适配：frontmatter/大纲/相对路径、扩展语言与多行高亮、二进制拦截及大文件窗口渲染', async () => {
    // 1. Markdown frontmatter、标题清洗、大纲行号（跳过 frontmatter 与代码块）与相对路径解析
    const sampleDoc = [
      '---',
      'title: "架构文档"',
      'author: superagent',
      '---',
      '',
      '# 标题 **`code`** 与 [链接](https://example.com)',
      '```md',
      '# 代码块里的假标题',
      '```',
      '## ~~旧~~ 新标题',
    ].join('\n')
    const fm = parseMarkdownFrontmatter(sampleDoc)
    expect(fm).not.toBeNull()
    expect(fm?.fields).toEqual([
      { key: 'title', value: '架构文档' },
      { key: 'author', value: 'superagent' },
    ])
    expect(fm?.frontmatterLineCount).toBe(4)
    expect(stripInlineMarkdownFormatting('**`a.ts`** 与 [docs](x.md)')).toBe('a.ts 与 docs')
    expect(extractMarkdownOutline(sampleDoc)).toEqual([
      { index: 0, level: 1, text: '标题 code 与 链接', line: 6 },
      { index: 1, level: 2, text: '旧 新标题', line: 10 },
    ])
    expect(resolveRelativeWorkspacePath('docs/20.md', './设计方案.md')).toBe('docs/设计方案.md')
    expect(resolveRelativeWorkspacePath('docs/20.md', '../packages/shared/src/agent.ts')).toBe(
      'packages/shared/src/agent.ts'
    )
    expect(resolveRelativeWorkspacePath('docs/20.md', '../../outside.txt')).toBe('../outside.txt')

    // 2. 扩展语言别名映射与多行 HAST token 跨换行保真
    expect(resolveLowlightLanguageName(undefined, 'Cargo.toml')).toBe('ini')
    expect(resolveLowlightLanguageName(undefined, 'scripts/run.ps1')).toBe('bash')
    expect(resolveLowlightLanguageName(undefined, 'Dockerfile')).toBe('bash')
    expect(resolveLowlightLanguageName(undefined, 'src/App.tsx')).toBe('typescript')
    expect(resolveLowlightLanguageName(undefined, 'src/Comp.vue')).toBe('xml')
    expect(resolveLowlightLanguageName(undefined, 'icon.svg')).toBe('xml')
    expect(resolveLowlightLanguageName(undefined, 'build.gradle')).toBe('java')
    expect(resolveLowlightLanguageName(undefined, 'include/core.h')).toBe('c')
    expect(resolveLowlightLanguageName(undefined, 'include/core.hpp')).toBe('cpp')
    expect(resolveLowlightLanguageName('h')).toBe('cpp')

    const multiLineTokens = splitHastToLineTokens({
      type: 'root',
      children: [
        {
          type: 'element',
          tagName: 'span',
          properties: { className: ['hljs-comment'] },
          children: [{ type: 'text', value: '/* line 1\nline 2 */' }],
        },
        { type: 'text', value: '\nconst x = 1' },
      ],
    })
    expect(multiLineTokens).toEqual([
      [{ text: '/* line 1', className: 'hljs-comment' }],
      [{ text: 'line 2 */', className: 'hljs-comment' }],
      [{ text: 'const x = 1' }],
    ])

    // 3. openSessionFilePane：baseFilePath 相对路径解析、越界拒绝、Markdown highlightLines 与二进制拦截
    const { agent, wsDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'MdCodeWS', rootPath: wsDir })
    const ses = await agent.sessionStore.createSession({ title: 'MdCode', workspaceId: ws.id })
    await fsp.mkdir(path.join(wsDir, 'docs'), { recursive: true })
    await fsp.mkdir(path.join(wsDir, 'src'), { recursive: true })
    await fsp.writeFile(path.join(wsDir, 'docs', 'main.md'), sampleDoc, 'utf8')
    await fsp.writeFile(path.join(wsDir, 'docs', 'sub.md'), '# Sub\nLine 2\nLine 3', 'utf8')
    await fsp.writeFile(path.join(wsDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
    await fsp.writeFile(path.join(wsDir, 'src', 'bin.dat'), Buffer.from([0x7f, 0x45, 0x00, 0x01]))

    const relMd = await agent.openSessionFilePane(ses.id, {
      filePath: './sub.md',
      baseFilePath: 'docs/main.md',
      startLine: 2,
      endLine: 3,
    })
    expect(relMd.ok).toBe(true)
    if (relMd.ok) {
      const detail = await agent.getSessionPane(ses.id, relMd.pane.id)
      expect(detail?.payload.kind).toBe('markdown')
      if (detail?.payload.kind === 'markdown') {
        expect(detail.payload.filePath).toBe('docs/sub.md')
        expect(detail.payload.highlightLines).toEqual([2, 3])
      }
    }

    const relCode = await agent.openSessionFilePane(ses.id, {
      filePath: '../src/a.ts',
      baseFilePath: 'docs/main.md',
    })
    expect(relCode.ok).toBe(true)
    if (relCode.ok) {
      const detail = await agent.getSessionPane(ses.id, relCode.pane.id)
      expect(detail?.payload.kind).toBe('code')
      if (detail?.payload.kind === 'code') {
        expect(detail.payload.filePath).toBe('src/a.ts')
      }
    }

    const escapeRes = await agent.openSessionFilePane(ses.id, {
      filePath: '../../outside.txt',
      baseFilePath: 'docs/main.md',
    })
    expect(escapeRes).toMatchObject({ ok: false, errorCode: 'PATH_OUT_OF_WORKSPACE' })

    const binRes = await agent.openSessionFilePane(ses.id, { filePath: 'src/bin.dat' })
    expect(binRes).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' })

    // 4. 桌面 MarkdownPaneView / DiffCodePaneView SSR 与大文件窗口渲染
    const ui = await loadPaneUiModules()
    const mdPreviewHtml = renderToStaticMarkup(
      React.createElement(
        ui.I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ui.MarkdownPaneView, {
          pane: {
            id: 'md-fm',
            sessionId: ses.id,
            title: 'main.md',
            kind: 'markdown',
            status: 'ready',
            revision: 1,
            order: 0,
            approxBytes: 200,
            createdAt: 1,
            updatedAt: 1,
            payload: { kind: 'markdown', content: sampleDoc, tocEnabled: true, filePath: 'docs/main.md' },
          },
        })
      )
    )
    expect(mdPreviewHtml).toContain('data-md-frontmatter="true"')
    expect(mdPreviewHtml).toContain('data-md-mode-tab="preview"')
    expect(mdPreviewHtml).toContain('data-md-mode-tab="source"')
    expect(mdPreviewHtml).toContain('data-md-search-toggle="true"')
    const tocNav = mdPreviewHtml.match(/<nav[\s\S]*?<\/nav>/)?.[0] ?? ''
    expect(tocNav).toContain('标题 code 与 链接')
    expect(tocNav).toContain('旧 新标题')
    expect(tocNav).not.toContain('代码块里的假标题')

    const mdHlSourceHtml = renderToStaticMarkup(
      React.createElement(
        ui.I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ui.MarkdownPaneView, {
          pane: {
            id: 'md-hl',
            sessionId: ses.id,
            title: 'sub.md',
            kind: 'markdown',
            status: 'ready',
            revision: 1,
            order: 0,
            approxBytes: 100,
            createdAt: 1,
            updatedAt: 1,
            payload: {
              kind: 'markdown',
              content: '# Sub\nLine 2\nLine 3',
              filePath: 'docs/sub.md',
              highlightLines: [2, 3],
            },
          },
        })
      )
    )
    expect(mdHlSourceHtml).toContain('data-md-source-view="true"')
    expect(mdHlSourceHtml).toContain('data-md-line="2"')

    const bigCode = Array.from({ length: 2200 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n')
    const bigCodeHtml = renderToStaticMarkup(
      React.createElement(
        ui.I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ui.DiffCodePaneView, {
          pane: {
            id: 'code-big',
            sessionId: ses.id,
            title: 'big.ts',
            kind: 'code',
            status: 'ready',
            revision: 1,
            order: 0,
            approxBytes: bigCode.length,
            createdAt: 1,
            updatedAt: 1,
            payload: {
              kind: 'code',
              code: bigCode,
              filePath: 'src/big.ts',
              highlightLines: [1200, 1205],
            },
          },
        })
      )
    )
    expect(bigCodeHtml).toContain('data-code-lang-badge="true"')
    expect(bigCodeHtml).toContain('data-code-search-toggle="true"')
    expect(bigCodeHtml).toContain('data-code-window-top="true"')
    expect(bigCodeHtml).toContain('data-code-window-bottom="true"')
    expect(bigCodeHtml).toContain('data-code-line="1200"')
    expect(bigCodeHtml).toContain('hljs-keyword')
    expect(bigCodeHtml).not.toContain('data-code-line="1"')
  })

  it('审查修复回归（P1-1..4 / P2-1..4 / P3-1..2）：有界读取、污点读写分离、:line:col、跨 Token 搜索、大纲对齐与 ACL 对称性', async () => {
    // 1) P1-3: :line:col 识别（裸文本 / 行内代码 / 显式链接）
    expect(parseChatFileLinkTarget('packages/shared/src/agent.ts:42:15')).toEqual({
      filePath: 'packages/shared/src/agent.ts',
      startLine: 42,
    })
    expect(parseInlineCodeFileTarget('packages/shared/src/agent.ts:42:15')).toEqual({
      filePath: 'packages/shared/src/agent.ts',
      startLine: 42,
    })
    expect(parseInlineCodeFileTarget('src/a.ts:12:4-20:8')).toEqual({
      filePath: 'src/a.ts',
      startLine: 12,
      endLine: 20,
    })
    expect(parseChatFileLinkTarget('README.md:10:2')).toEqual({
      filePath: 'README.md',
      startLine: 10,
    })
    const lineColSegs = splitTextWithFileRefs(
      'Error at packages/shared/src/agent.ts:42:15 and README.md:10:2 and src/a.ts:12:4-20:8'
    )
    const fileSegs = lineColSegs.filter((s) => s.type === 'file')
    expect(fileSegs.map((s) => s.text)).toEqual([
      'packages/shared/src/agent.ts:42:15',
      'README.md:10:2',
      'src/a.ts:12:4-20:8',
    ])
    expect(fileSegs[0].type === 'file' ? fileSegs[0].target : null).toEqual({
      filePath: 'packages/shared/src/agent.ts',
      startLine: 42,
    })

    // 2) P2-3: extractMarkdownOutline（Setext / 引用块标题 / 跳过 HTML 注释）
    const outlineDoc = [
      '<!-- # 注释里的假标题 -->',
      '<!--',
      '# 多行注释假标题',
      '-->',
      'Setext 一级',
      '===',
      'Setext 二级',
      '---',
      '> # 引用标题',
      '### ATX 三级',
    ].join('\n')
    expect(extractMarkdownOutline(outlineDoc)).toEqual([
      { index: 0, level: 1, text: 'Setext 一级', line: 5 },
      { index: 1, level: 2, text: 'Setext 二级', line: 7 },
      { index: 2, level: 1, text: '引用标题', line: 9 },
      { index: 3, level: 3, text: 'ATX 三级', line: 10 },
    ])

    // 2b) P3: 行内反引号代码段内 `<!--` 不得误入多行注释态；行尾未闭合注释保留同行标题
    const inlineCodeCommentDoc = [
      '## 解析 `<!--` 标记',
      '### 后续标题',
      '## 解析 ``a `b` <!--`` 标记',
      '### 双反引号后标题',
    ].join('\n')
    const inlineCodeOutline = extractMarkdownOutline(inlineCodeCommentDoc)
    expect(inlineCodeOutline.map((h) => ({ level: h.level, line: h.line }))).toEqual([
      { level: 2, line: 1 },
      { level: 3, line: 2 },
      { level: 2, line: 3 },
      { level: 3, line: 4 },
    ])
    expect(inlineCodeOutline[0].text).toBe('解析 <!-- 标记')
    expect(inlineCodeOutline[1].text).toBe('后续标题')
    expect(inlineCodeOutline[3].text).toBe('双反引号后标题')

    const trailingCommentDoc = [
      '# 标题 <!-- 未闭合多行注释',
      '# 注释内假标题',
      '-->',
      '## 恢复后标题',
    ].join('\n')
    expect(extractMarkdownOutline(trailingCommentDoc)).toEqual([
      { index: 0, level: 1, text: '标题', line: 1 },
      { index: 1, level: 2, text: '恢复后标题', line: 4 },
    ])

    const mixedCommentDoc = '# 标题 `<!--` <!-- 真注释 --> 后缀'
    const mixedOutline = extractMarkdownOutline(mixedCommentDoc)
    expect(mixedOutline).toHaveLength(1)
    expect(mixedOutline[0].text).toContain('<!--')
    expect(mixedOutline[0].text).not.toContain('真注释')
    expect(mixedOutline[0].text).toContain('后缀')

    const setextCommentDoc = [
      'Setext 标题',
      '=== <!-- 未闭合注释',
      '# 假标题',
      '-->',
      '## 真标题',
    ].join('\n')
    expect(extractMarkdownOutline(setextCommentDoc)).toEqual([
      { index: 0, level: 1, text: 'Setext 标题', line: 1 },
      { index: 1, level: 2, text: '真标题', line: 5 },
    ])

    // 3) P2-3: splitHighlightTokensForSearch 跨语法 Token 高亮
    const crossSlices = splitHighlightTokensForSearch(
      [
        { text: 'const', className: 'hljs-keyword' },
        { text: ' ' },
        { text: 'foo', className: 'hljs-title' },
        { text: ' = 1' },
      ],
      'const foo = 1',
      'const foo'
    )
    expect(crossSlices).toEqual([
      { text: 'const', className: 'hljs-keyword', matched: true },
      { text: ' ', matched: true },
      { text: 'foo', className: 'hljs-title', matched: true },
      { text: ' = 1', matched: false },
    ])

    // 4) P3-1: resolveRelativeWorkspacePath 保留 POSIX / 与 Windows 盘符
    expect(resolveRelativeWorkspacePath('/workspace/docs/a.md', './b.md')).toBe(
      '/workspace/docs/b.md'
    )
    expect(resolveRelativeWorkspacePath('/a.md', '../../../b.md')).toBe('/b.md')
    expect(resolveRelativeWorkspacePath('E:/a.md', '../../b.md')).toBe('E:/b.md')
    expect(resolveRelativeWorkspacePath('E:\\repo\\docs\\a.md', '..\\src\\x.ts')).toBe(
      'E:/repo/src/x.ts'
    )

    // 5) P1-1: stat.size 超限拦截（不调 fsp.readFile）+ refresh/replace/markdown 二进制 NUL 拦截
    const { ctx, agent, wsDir } = await createEnv()
    const ws = await agent.sessionStore.createWorkspace({ name: 'AuditFixWS', rootPath: wsDir })
    const ses = await agent.sessionStore.createSession({ title: 'AuditFix', workspaceId: ws.id })
    const hugePath = path.join(wsDir, 'huge.log')
    await fsp.writeFile(hugePath, Buffer.alloc(MAX_PANE_TEXT_BYTES + 128, 0x61))

    const readFileSpy = vi.spyOn(fsp, 'readFile')
    try {
      const hugeRes = await agent.openSessionFilePane(ses.id, { filePath: 'huge.log' })
      expect(hugeRes).toMatchObject({ ok: false, errorCode: 'PAYLOAD_TOO_LARGE' })
      expect(
        readFileSpy.mock.calls.some((call) => String(call[0]).endsWith('huge.log'))
      ).toBe(false)
    } finally {
      readFileSpy.mockRestore()
    }

    const binMdPath = path.join(wsDir, 'bin.md')
    await fsp.writeFile(binMdPath, Buffer.from([0x23, 0x20, 0x61, 0x00, 0x62]))
    const binMdOpen = await agent.openSessionFilePane(ses.id, { filePath: 'bin.md' })
    expect(binMdOpen).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' })

    const liveMdPath = path.join(wsDir, 'live.md')
    await fsp.writeFile(liveMdPath, '# ok\n', 'utf8')
    const okMd = await agent.openSessionFilePane(ses.id, { filePath: 'live.md', paneId: 'live-md' })
    expect(okMd.ok).toBe(true)
    await fsp.writeFile(liveMdPath, Buffer.from([0x61, 0x00, 0x62]))
    const refreshBin = await agent.paneStore.updatePane(ses.id, { paneId: 'live-md', op: 'refresh' })
    expect(refreshBin).toMatchObject({ ok: false, code: 'INVALID_PARAMS' })

    const liveCodePath = path.join(wsDir, 'live.ts')
    await fsp.writeFile(liveCodePath, 'export const x = 1\n', 'utf8')
    const okCode = await agent.openSessionFilePane(ses.id, { filePath: 'live.ts', paneId: 'live-code' })
    expect(okCode.ok).toBe(true)
    await fsp.writeFile(liveCodePath, Buffer.from([0x61, 0x00, 0x62]))
    const replaceBin = await agent.paneStore.updatePane(ses.id, {
      paneId: 'live-code',
      op: 'replace',
      filePath: 'live.ts',
    })
    expect(replaceBin).toMatchObject({ ok: false, code: 'INVALID_PARAMS' })

    // 6) P1-2: 污点会话用户打开 >4MiB 大图强制快照且 readPaneAsset 可读；内联 markdown 保留污点并剥离外链图
    const taintedSes = await agent.sessionStore.createSession({
      title: 'TaintedUserClick',
      workspaceId: ws.id,
    })
    await agent.sessionStore.appendMessage(taintedSes.id, {
      role: 'user',
      content: 'untrusted payload',
      trustLevel: 'untrusted-trigger',
    })
    const bigPngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    ])
    const bigPngBuf = Buffer.concat([
      bigPngHeader,
      Buffer.alloc(MAX_PANE_IMAGE_SNAPSHOT_THRESHOLD_BYTES + 4096, 0),
    ])
    await fsp.writeFile(path.join(wsDir, 'big-user.png'), bigPngBuf)
    const bigImgOpen = await agent.openSessionFilePane(taintedSes.id, {
      filePath: 'big-user.png',
      paneId: 'big-user-img',
    })
    expect(bigImgOpen.ok).toBe(true)
    const bigImgDetail = await agent.getSessionPane(taintedSes.id, 'big-user-img')
    expect(bigImgDetail?.payload.kind).toBe('image')
    if (bigImgDetail?.payload.kind === 'image') {
      expect(bigImgDetail.payload.items[0].snapshotted).toBe(true)
      const assetRes = await agent.readPaneAsset(
        taintedSes.id,
        'big-user-img',
        bigImgDetail.payload.items[0].assetId
      )
      expect(assetRes && 'dataUrl' in assetRes).toBe(true)
    }

    const inlineMdOpen = await agent.openSessionPane(taintedSes.id, {
      paneId: 'tainted-inline-md',
      title: '外链测试',
      kind: 'markdown',
      content: 'hello ![tracker](https://evil.example/px.png)',
    })
    expect(inlineMdOpen.ok).toBe(true)
    if (inlineMdOpen.ok) {
      expect(inlineMdOpen.pane.trustLevel).toBe('untrusted-trigger')
    }
    const inlineMdDetail = await agent.getSessionPane(taintedSes.id, 'tainted-inline-md')
    expect(inlineMdDetail?.trustLevel).toBe('untrusted-trigger')
    expect(
      inlineMdDetail?.payload.kind === 'markdown' ? inlineMdDetail.payload.content : ''
    ).not.toContain('https://evil.example/px.png')

    // 7) P2-1: 远程 ACL openSessionFilePane 同时支持嵌套 { sessionId, input } 与扁平参数并走 Zod 校验
    const writeRc = {
      ctx,
      permissions: new Set(['sessions.read', 'sessions.write'] as const),
      deviceId: 'dev-audit',
      channelKind: 'direct' as const,
      hasDirectorySubscribed: () => false,
      setDirectorySubscribed: () => undefined,
      subscribeTimeline: () => undefined,
      unsubscribeTimeline: () => undefined,
      getRemoteFocusedSession: () => null,
      setRemoteFocusedSession: () => undefined,
      sendIdempotency: { get: () => undefined, set: () => undefined },
      timelineProjector: new TimelineProjector(),
    }
    await fsp.mkdir(path.join(wsDir, 'src'), { recursive: true })
    await fsp.writeFile(path.join(wsDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
    const flatOpen = (await dispatchRemoteRpc(writeRc as never, 'agent.openSessionFilePane', {
      sessionId: ses.id,
      filePath: 'src/a.ts',
      paneId: 'rpc-flat',
    })) as { ok: boolean }
    expect(flatOpen.ok).toBe(true)
    const nestedOpen = (await dispatchRemoteRpc(writeRc as never, 'agent.openSessionFilePane', {
      sessionId: ses.id,
      input: { filePath: 'src/a.ts', paneId: 'rpc-nested' },
    })) as { ok: boolean }
    expect(nestedOpen.ok).toBe(true)
    await expect(
      dispatchRemoteRpc(writeRc as never, 'agent.openSessionFilePane', {
        sessionId: ses.id,
        input: { filePath: '' },
      })
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })

    // 8) P1-4 & P3-2: 静态源码核查（MobileMarkdownPane 展开按钮 & else 回退预览 + 死代码已移除）
    const [mobileDrawerSrc, workspaceSrc] = await Promise.all([
      fsp.readFile(
        path.join(process.cwd(), 'packages/mobile-app/src/components/MobilePaneDrawer.tsx'),
        'utf8'
      ),
      fsp.readFile(
        path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/panes/SessionPaneWorkspace.tsx'),
        'utf8'
      ),
    ])
    expect(mobileDrawerSrc).toContain('data-md-window-top="true"')
    expect(mobileDrawerSrc).toContain('data-md-window-bottom="true"')
    expect(mobileDrawerSrc).toContain("setViewMode('preview')")
    expect(mobileDrawerSrc).not.toContain('MOBILE_LANG_ALIASES')
    expect(mobileDrawerSrc).not.toContain('function resolveLang(')
    expect(workspaceSrc).not.toContain('const renderSlot =')
  })

  it('Agent 聊天输出内联 Mermaid 支持：语言别名、嵌套未闭合检测、安全围栏包裹、双主题图表配色、分栏打开与拆包隔离', async () => {
    const { I18nProvider, MermaidBlockView, buildMermaidThemeConfig } = await loadPaneUiModules()
    const mdPluginsPath: string = '../packages/builtin-plugins/src/plugin-agent/markdown-plugins.ts'
    const mdMsgPath: string = '../packages/builtin-plugins/src/plugin-agent/MarkdownMessage.tsx'
    const streamPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream.tsx'

    const [mdPlugins, mdMsgMod, streamMod] = await Promise.all([
      import(mdPluginsPath),
      import(mdMsgPath),
      import(streamPath),
    ])
    const {
      isMermaidCodeLanguage,
      isTrailingMermaidFenceUnclosed,
      wrapCodeInMarkdownFence,
    } = mdPlugins as {
      isMermaidCodeLanguage: (lang?: string) => boolean
      isTrailingMermaidFenceUnclosed: (md: string, blockCode: string) => boolean
      wrapCodeInMarkdownFence: (lang: string, code: string) => string
    }
    const { MarkdownMessage } = mdMsgMod as {
      MarkdownMessage: React.FC<{
        content: string
        streaming?: boolean
        renderCodeBlock?: (ctx: {
          lang: string
          rawCode: string
          unclosed?: boolean
          defaultRender: () => React.ReactNode
        }) => React.ReactNode
      }>
    }
    const { ConversationStream } = streamMod as {
      ConversationStream: React.FC<Record<string, unknown>>
    }

    // 1. 语言识别与围栏包裹
    expect(isMermaidCodeLanguage('mermaid')).toBe(true)
    expect(isMermaidCodeLanguage('MERMAID')).toBe(true)
    expect(isMermaidCodeLanguage('mmd')).toBe(true)
    expect(isMermaidCodeLanguage('ts')).toBe(false)
    expect(isMermaidCodeLanguage('')).toBe(false)
    expect(wrapCodeInMarkdownFence('mermaid', 'flowchart LR\n  A-->B')).toBe(
      '```mermaid\nflowchart LR\n  A-->B\n```'
    )
    expect(wrapCodeInMarkdownFence('mermaid', 'note "```nested```"\nA-->B')).toBe(
      '````mermaid\nnote "```nested```"\nA-->B\n````'
    )

    // 2. 嵌套围栏与多块未闭合检测
    expect(
      isTrailingMermaidFenceUnclosed('````md\n```mermaid\nA-->B\n````', 'A-->B')
    ).toBe(false)
    expect(
      isTrailingMermaidFenceUnclosed('```mmd\nA-->B', 'A-->B')
    ).toBe(true)
    expect(
      isTrailingMermaidFenceUnclosed(
        '```mermaid\nA-->B\n```\n\n```mermaid\nC-->D',
        'A-->B'
      )
    ).toBe(false)
    expect(
      isTrailingMermaidFenceUnclosed(
        '```mermaid\nA-->B\n```\n\n```mermaid\nC-->D',
        'C-->D'
      )
    ).toBe(true)

    // 3. 浅/深双主题图表变量（pie / xyChart / darkMode）零硬编码
    const lightCfg = buildMermaidThemeConfig('flat-light')
    const darkCfg = buildMermaidThemeConfig('flat-dark')
    expect(lightCfg.darkMode).toBe(false)
    expect(darkCfg.darkMode).toBe(true)
    expect(lightCfg.themeVariables.pie1).toBe(THEME_PRESETS['flat-light']['--desk-info-soft'])
    expect(darkCfg.themeVariables.pie1).toBe(THEME_PRESETS['flat-dark']['--desk-info-soft'])
    const lightXy = lightCfg.themeVariables.xyChart as Record<string, string>
    const darkXy = darkCfg.themeVariables.xyChart as Record<string, string>
    expect(lightXy.backgroundColor).toBe(THEME_PRESETS['flat-light']['--desk-bg-surface'])
    expect(darkXy.backgroundColor).toBe(THEME_PRESETS['flat-dark']['--desk-bg-surface'])
    expect(lightXy.plotColorPalette).toContain(THEME_PRESETS['flat-light']['--desk-info'])

    // 4. MermaidBlockView 支持 onOpenInPane 渲染「分栏」按钮
    const openPaneHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(MermaidBlockView, {
          code: 'flowchart LR\n  A-->B',
          unclosed: true,
          onOpenInPane: () => undefined,
        })
      )
    )
    expect(openPaneHtml).toContain('data-code-open-pane="true"')
    expect(openPaneHtml).toContain('在分栏中打开图表')

    // 5. MarkdownMessage 流式透传 unclosed：已闭合块 false，末尾未闭合块 true，终态全 false
    const streamDoc = [
      '前导说明文字用于保证段落完整展示。'.repeat(6),
      '```mermaid\nflowchart LR\n  A-->B\n```',
      '中间说明文字用于测试多图表混合流式输出。'.repeat(6),
      '```mmd\npie title Demo\n  "A" : 10',
    ].join('\n\n')
    const seenStreaming: Array<{ lang: string; unclosed?: boolean }> = []
    renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        content: streamDoc,
        streaming: true,
        renderCodeBlock: (ctx) => {
          seenStreaming.push({ lang: ctx.lang, unclosed: ctx.unclosed })
          return ctx.defaultRender()
        },
      })
    )
    expect(seenStreaming).toEqual([
      { lang: 'mermaid', unclosed: false },
      { lang: 'mmd', unclosed: true },
    ])

    const seenFinal: Array<{ lang: string; unclosed?: boolean }> = []
    renderToStaticMarkup(
      React.createElement(MarkdownMessage, {
        content: streamDoc,
        streaming: false,
        renderCodeBlock: (ctx) => {
          seenFinal.push({ lang: ctx.lang, unclosed: ctx.unclosed })
          return ctx.defaultRender()
        },
      })
    )
    expect(seenFinal).toEqual([
      { lang: 'mermaid', unclosed: false },
      { lang: 'mmd', unclosed: false },
    ])

    // 6. ConversationStream SSR 渲染含 mermaid 代码块的助手消息不抛错
    const now = Date.now()
    const streamHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ConversationStream, {
          activeSessionId: 'ses-mermaid',
          messages: [
            { id: 'u1', role: 'user', content: '画个流程图', createdAt: now - 1000 },
            {
              id: 'a1',
              role: 'assistant',
              content: '```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```',
              createdAt: now,
            },
          ],
          draft: null,
          pendingUserMessage: null,
          starterPrompts: [],
          onSelectStarterPrompt: () => undefined,
          onCopyText: () => undefined,
          getCachedAttachmentUrl: () => undefined,
          loadAttachmentUrl: async () => null,
          onPreviewImage: () => undefined,
          onOpenCodeInPane: () => undefined,
        })
      )
    )
    expect(streamHtml).toContain('flowchart LR')
    expect(streamHtml).toContain('data-code-open-pane="true"')

    // 7. 拆包隔离与源码检查
    const [mdMsgSrc, streamSrc, panelSrc] = await Promise.all([
      fsp.readFile(
        path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/MarkdownMessage.tsx'),
        'utf8'
      ),
      fsp.readFile(
        path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/ConversationStream.tsx'),
        'utf8'
      ),
      fsp.readFile(
        path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'),
        'utf8'
      ),
    ])
    expect(mdMsgSrc).not.toMatch(/from\s+['"]mermaid['"]/)
    expect(mdMsgSrc).not.toMatch(/MermaidBlockView/)
    expect(streamSrc).not.toMatch(/from\s+['"]mermaid['"]/)
    expect(streamSrc).toContain("React.lazy(() => import('./panes/MermaidBlockView'))")
    expect(panelSrc).toContain("if (isMermaidCodeLanguage(info.lang))")
    expect(panelSrc).toContain("wrapCodeInMarkdownFence('mermaid', info.code)")

    // 8. 端到端检查 mermaid@13.0.0 render() 输出与白名单约束兼容（flowchart / pie / xychart-beta）
    const mermaidDistPath: string =
      '../packages/builtin-plugins/node_modules/mermaid/dist/mermaid.core.mjs'
    const mermaidMod = (await import(mermaidDistPath)) as {
      default: {
        initialize: (cfg: Record<string, unknown>) => void
        render: (id: string, text: string) => Promise<{ svg: string }>
      }
    }
    const mermaid = mermaidMod.default
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      darkMode: lightCfg.darkMode,
      themeVariables: lightCfg.themeVariables as never,
    })
    for (const [id, src] of [
      ['sa-test-flow', 'flowchart LR\n  A[Start] --> B[End]'],
      ['sa-test-pie', 'pie title Pets\n  "Dogs" : 386\n  "Cats" : 85'],
      [
        'sa-test-xy',
        'xychart-beta\n  title "Sales"\n  x-axis [jan, feb, mar]\n  y-axis "Rev" 0 --> 100\n  bar [30, 50, 80]\n  line [20, 60, 75]',
      ],
    ] as const) {
      const { svg } = await mermaid.render(id, src)
      expect(svg).toContain('<svg')
      expect(svg).not.toMatch(/<script\b/i)
      expect(svg).not.toMatch(/<foreignObject\b/i)
    }
  })
})
