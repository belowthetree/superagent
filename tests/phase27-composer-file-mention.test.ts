import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  AgentService,
  HOME_FALLBACK_IGNORED_DIRECTORY_NAMES,
  IGNORED_DIRECTORY_NAMES,
  LlmRouterService,
  searchDirectoryEntries,
  searchWorkspaceFileSuggestions,
} from '@superagent/builtin-plugins/host'
import {
  applyFileMentionSelection,
  buildPathHighlightSegments,
  canStartFileMention,
  extractFileMentionTokens,
  findActiveFileMention,
  formatFileMention,
  insertAtTrigger,
  insertMultipleFileMentions,
  removeFileMentionToken,
  resolveFileMentionKeyAction,
  splitPathHighlightSegments,
  toMentionPath,
  type HighlightSegment,
  type ParsedFileMentionToken,
} from '../packages/builtin-plugins/src/plugin-agent/composer-file-mentions'
import type {
  AgentFileSuggestionEntry,
  AgentFileSuggestionsResponse,
} from '@superagent/shared'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix = 'sa-p27-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createAgentEnv(repoRoot: string) {
  const userdataParent = await makeTempDir('sa-p27-ud-')
  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir: path.join(userdataParent, 'userdata'),
    repoRoot,
    sharedRuntimeDir: path.join(userdataParent, 'shared-runtime'),
    autoGrantPermissions: true,
    disableWin32Mutations: true,
    listDisplays: () => [],
  }
  ctx.provide('hostDeps', deps)
  const gateway = new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)
  new LlmRouterService(ctx)
  const agent = new AgentService(ctx)
  return { ctx, gateway, agent }
}

async function runGit(cwd: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync('git', args, { cwd, windowsHide: true })
    return true
  } catch {
    return false
  }
}

describe('Phase 27: @ file mention autocomplete in Agent composer', () => {
  it('parses, detects, formats, inserts, and removes file mentions following Paseo grammar', () => {
    expect(canStartFileMention('@src', 0)).toBe(true)
    expect(canStartFileMention('see @src', 4)).toBe(true)
    expect(canStartFileMention('(@src', 1)).toBe(true)
    expect(canStartFileMention('看这里，@src', 4)).toBe(true)
    expect(canStartFileMention('alice@example.com', 5)).toBe(false)
    expect(canStartFileMention('noreply+@example.com', 8)).toBe(false)

    expect(findActiveFileMention('@src/app', 8)).toEqual({
      start: 0,
      end: 8,
      query: 'src/app',
    })
    const mid = 'read @src/com before merging'
    expect(findActiveFileMention(mid, mid.indexOf(' before'))).toEqual({
      start: mid.indexOf('@'),
      end: mid.indexOf(' before'),
      query: 'src/com',
    })
    expect(findActiveFileMention('please review @src/components now')).toBeNull()
    expect(findActiveFileMention('@ ')).toBeNull()
    expect(findActiveFileMention('alice@example.com')).toBeNull()
    expect(findActiveFileMention('noreply+@example.com')).toBeNull()
    expect(findActiveFileMention('user <12345+user@noreply.example.com>')).toBeNull()
    expect(findActiveFileMention('check @foo<bar>')).toBeNull()
    expect(findActiveFileMention('done @"src/a.ts" ')).toBeNull()
    const afterEmail = 'user <12345+user@noreply.example.com> and @file'
    expect(findActiveFileMention(afterEmail)).toEqual({
      start: afterEmail.lastIndexOf('@'),
      end: afterEmail.length,
      query: 'file',
    })

    expect(formatFileMention('src/app.ts')).toBe('@"src/app.ts"')
    expect(formatFileMention('docs/a "b".md')).toBe('@"docs/a \\"b\\".md"')
    expect(formatFileMention('src\\win\\path.ts')).toBe('@"src\\\\win\\\\path.ts"')

    expect(
      applyFileMentionSelection('open @ap', { start: 5, end: 8, query: 'ap' }, 'src/app.ts')
    ).toEqual({
      text: 'open @"src/app.ts" ',
      cursorPos: 19,
    })
    expect(
      applyFileMentionSelection(
        'open @ap next',
        { start: 5, end: 8, query: 'ap' },
        'src/app.ts'
      )
    ).toEqual({
      text: 'open @"src/app.ts" next',
      cursorPos: 19,
    })
    expect(
      applyFileMentionSelection(
        'open @rea\nThen',
        { start: 5, end: 9, query: 'rea' },
        'README.md'
      )
    ).toEqual({
      text: 'open @"README.md" \nThen',
      cursorPos: 18,
    })

    expect(insertAtTrigger('', 0)).toEqual({ text: '@', cursorPos: 1 })
    expect(insertAtTrigger('check', 5)).toEqual({ text: 'check @', cursorPos: 7 })
    expect(insertAtTrigger('check ', 6)).toEqual({ text: 'check @', cursorPos: 7 })

    expect(toMentionPath('E:\\Project\\app\\src\\index.ts', 'E:\\Project\\app')).toBe(
      'src/index.ts'
    )
    expect(toMentionPath('e:/project/app/docs/readme.md', 'E:\\Project\\app\\')).toBe(
      'docs/readme.md'
    )
    expect(toMentionPath('D:\\Other\\file.txt', 'E:\\Project\\app')).toBe('D:/Other/file.txt')
    expect(toMentionPath('E:\\Solo\\file.txt', null)).toBe('E:/Solo/file.txt')

    expect(
      insertMultipleFileMentions('see @re', { start: 4, end: 7, query: 're' }, 7, [
        'README.md',
        'src/app.ts',
      ])
    ).toEqual({
      text: 'see @"README.md" @"src/app.ts" ',
      cursorPos: 31,
    })
    expect(insertMultipleFileMentions('see', null, 3, ['a.ts', 'b.ts'])).toEqual({
      text: 'see @"a.ts" @"b.ts" ',
      cursorPos: 20,
    })

    const tokens = extractFileMentionTokens(
      'compare @"src/app.ts" with @"docs/a \\"b\\".md" mail u@"x.com"'
    )
    expect(tokens).toHaveLength(2)
    expect(tokens[0]).toMatchObject({ path: 'src/app.ts', basename: 'app.ts' })
    expect(tokens[1]).toMatchObject({ path: 'docs/a "b".md', basename: 'a "b".md' })

    const single = extractFileMentionTokens('a @"src/app.ts" b')
    expect(removeFileMentionToken('a @"src/app.ts" b', single[0])).toBe('a b')
    const atStart = extractFileMentionTokens('@"src/app.ts" hello')
    expect(removeFileMentionToken('@"src/app.ts" hello', atStart[0])).toBe('hello')
    const atEnd = extractFileMentionTokens('hello @"src/app.ts"')
    expect(removeFileMentionToken('hello @"src/app.ts"', atEnd[0])).toBe('hello')

    const hl = buildPathHighlightSegments('src/components/Panel.tsx', 'pan')
    expect(hl.some((s) => s.marked && s.text === 'Pan')).toBe(true)
    expect(hl.map((s) => s.text).join('')).toBe('src/components/Panel.tsx')

    const split = splitPathHighlightSegments('src/components/Panel.tsx', 'pnl')
    expect(split.dirSegments.map((s) => s.text).join('')).toBe('src/components/')
    expect(split.baseSegments.map((s) => s.text).join('')).toBe('Panel.tsx')
    expect(split.baseSegments.filter((s) => s.marked).map((s) => s.text).join('')).toBe('Pnl')
  })

  it('searches workspace files with ranking, hidden dirs, .gitignore, symlink confinement, and fallback', async () => {
    const wsRoot = await makeTempDir('sa-p27-ws-')
    const outsideDir = await makeTempDir('sa-p27-out-')
    await fsp.writeFile(path.join(outsideDir, 'secret.txt'), 'secret')

    await fsp.mkdir(path.join(wsRoot, 'src', 'components'), { recursive: true })
    await fsp.mkdir(path.join(wsRoot, 'node_modules', 'pkg'), { recursive: true })
    await fsp.mkdir(path.join(wsRoot, 'dist'), { recursive: true })
    await fsp.mkdir(path.join(wsRoot, 'out'), { recursive: true })
    await fsp.mkdir(path.join(wsRoot, '.git'), { recursive: true })
    await fsp.mkdir(path.join(wsRoot, '.github', 'workflows'), { recursive: true })

    await fsp.writeFile(path.join(wsRoot, 'README.md'), '# hello')
    await fsp.writeFile(path.join(wsRoot, '.env'), 'KEY=VAL')
    await fsp.writeFile(path.join(wsRoot, 'src', 'app.ts'), 'export const a = 1')
    await fsp.writeFile(path.join(wsRoot, 'src', 'my-app-helper.ts'), 'export const b = 2')
    await fsp.writeFile(path.join(wsRoot, 'src', 'components', 'AppPanel.tsx'), '')
    await fsp.writeFile(path.join(wsRoot, 'src', 'components', 'a_p_p_util.ts'), '')
    await fsp.writeFile(path.join(wsRoot, 'node_modules', 'pkg', 'index.js'), '')
    await fsp.writeFile(path.join(wsRoot, 'dist', 'bundle.js'), '')
    await fsp.writeFile(path.join(wsRoot, 'out', 'main.js'), '')
    await fsp.writeFile(path.join(wsRoot, '.git', 'HEAD'), 'ref: refs/heads/main')
    await fsp.writeFile(path.join(wsRoot, '.github', 'workflows', 'ci.yml'), 'name: ci')

    try {
      await fsp.symlink(
        path.join(outsideDir, 'secret.txt'),
        path.join(wsRoot, 'escape-link.txt'),
        'file'
      )
    } catch {
      // Windows without symlink privilege may skip symlink creation
    }

    // Blank query lists immediate non-hidden, non-ignored children
    const blankRes = await searchWorkspaceFileSuggestions({ cwd: wsRoot, query: '' })
    expect(blankRes.pathFormat).toBe('relative')
    const blankPaths = blankRes.entries.map((e) => e.path)
    expect(blankPaths).toContain('README.md')
    expect(blankPaths).toContain('src')
    expect(blankPaths).not.toContain('node_modules')
    expect(blankPaths).not.toContain('dist')
    expect(blankPaths).not.toContain('out')
    expect(blankPaths).not.toContain('.git')
    expect(blankPaths).not.toContain('.env')
    expect(blankPaths).not.toContain('escape-link.txt')

    // Ranking: exact / prefix / substring / fuzzy
    const appRes = await searchWorkspaceFileSuggestions({ cwd: wsRoot, query: 'app.ts' })
    expect(appRes.entries[0]?.path).toBe('src/app.ts')

    const appPrefixRes = await searchWorkspaceFileSuggestions({ cwd: wsRoot, query: 'app' })
    const appPaths = appPrefixRes.entries.map((e) => e.path)
    expect(appPaths.indexOf('src/app.ts')).toBeLessThan(appPaths.indexOf('src/my-app-helper.ts'))
    expect(appPaths.indexOf('src/components/AppPanel.tsx')).toBeLessThan(
      appPaths.indexOf('src/components/a_p_p_util.ts')
    )
    expect(appPaths).not.toContain('node_modules/pkg/index.js')

    // Slash path query
    const slashRes = await searchWorkspaceFileSuggestions({ cwd: wsRoot, query: 'src/comp' })
    expect(slashRes.entries.some((e) => e.path === 'src/components')).toBe(true)

    // Explicit dot query finds .env and .github workflows
    const envRes = await searchWorkspaceFileSuggestions({ cwd: wsRoot, query: '.env' })
    expect(envRes.entries.some((e) => e.path === '.env')).toBe(true)
    const ghRes = await searchWorkspaceFileSuggestions({ cwd: wsRoot, query: '.github/work' })
    expect(ghRes.entries.some((e) => e.path === '.github/workflows/ci.yml')).toBe(true)

    // Parent traversal outside root returns nothing
    const escapeEntries = await searchDirectoryEntries({
      root: wsRoot,
      query: '../secret.txt',
      pathFormat: 'relative',
    })
    expect(escapeEntries.some((e) => e.path.includes('secret'))).toBe(false)

    // Respect .gitignore while still finding exact gitignored file (use a fresh root to avoid 8s cache)
    const gitWsRoot = await makeTempDir('sa-p27-git-')
    const hasGit = await runGit(gitWsRoot, ['init'])
    if (hasGit) {
      await fsp.writeFile(path.join(gitWsRoot, '.gitignore'), 'ignored-log.txt\n')
      await fsp.writeFile(path.join(gitWsRoot, 'ignored-log.txt'), 'debug')
      await fsp.writeFile(path.join(gitWsRoot, 'tracked.txt'), 'ok')
      const ignoredSearch = await searchWorkspaceFileSuggestions({
        cwd: gitWsRoot,
        query: 'ignored-log',
      })
      expect(ignoredSearch.entries.some((e) => e.path === 'ignored-log.txt')).toBe(false)

      const exactIgnored = await searchWorkspaceFileSuggestions({
        cwd: gitWsRoot,
        query: 'ignored-log.txt',
      })
      expect(exactIgnored.entries[0]?.path).toBe('ignored-log.txt')
    }

    // Unbound workspace fallback returns absolute forward-slash paths
    const fallbackRes = await searchWorkspaceFileSuggestions({
      query: `${wsRoot.replace(/\\/g, '/')}/`,
    })
    expect(fallbackRes.pathFormat).toBe('absolute')
    expect(fallbackRes.entries.some((e) => e.path.endsWith('/README.md'))).toBe(true)
  })

  it('resolves session workspace in AgentService.suggestFiles and handles OSBridgeService.pickFiles', async () => {
    const wsRoot = await makeTempDir('sa-p27-host-')
    await fsp.mkdir(path.join(wsRoot, 'src'), { recursive: true })
    await fsp.writeFile(path.join(wsRoot, 'src', 'hello.ts'), 'export const hi = true')

    const { ctx, gateway, agent } = await createAgentEnv(wsRoot)
    const ws = await agent.createWorkspace({ name: 'Demo', rootPath: wsRoot })
    const session = await agent.createSession({ workspaceId: ws.id })

    const viaRpc = await gateway.invokeLocal<AgentFileSuggestionsResponse>('agent.suggestFiles', [
      {
        sessionId: session.id,
        query: 'hello',
      },
    ])
    expect(viaRpc.pathFormat).toBe('relative')
    expect(viaRpc.entries).toEqual([{ path: 'src/hello.ts', kind: 'file' }])

    // OSBridgeService.pickFiles
    const dialogCalls: Array<{ arity: number; parent?: unknown; options?: Record<string, unknown> }> = []
    let nextResult: { canceled: boolean; filePaths: string[] } = {
      canceled: false,
      filePaths: ['E:\\a.ts', 'E:\\b.ts'],
    }
    const osBridge = new OSBridgeService(ctx, {
      dialog: {
        showOpenDialog: async (...args: unknown[]) => {
          if (args.length === 2) {
            dialogCalls.push({
              arity: 2,
              parent: args[0],
              options: args[1] as Record<string, unknown>,
            })
          } else {
            dialogCalls.push({ arity: 1, options: args[0] as Record<string, unknown> })
          }
          return nextResult
        },
      } as unknown as Electron.Dialog,
    })
    const visibleParent = {
      isDestroyed: () => false,
      isVisible: () => true,
    } as unknown as Electron.BrowserWindow
    const destroyedParent = {
      isDestroyed: () => true,
      isVisible: () => true,
    } as unknown as Electron.BrowserWindow
    const hiddenParent = {
      isDestroyed: () => false,
      isVisible: () => false,
    } as unknown as Electron.BrowserWindow

    expect(await osBridge.pickFiles(visibleParent, wsRoot)).toEqual(['E:\\a.ts', 'E:\\b.ts'])
    expect(dialogCalls[0]?.arity).toBe(2)
    expect(dialogCalls[0]?.parent).toBe(visibleParent)
    expect(dialogCalls[0]?.options?.defaultPath).toBe(wsRoot)
    expect(dialogCalls[0]?.options?.properties).toEqual(['openFile', 'multiSelections'])

    expect(await osBridge.pickFiles(destroyedParent)).toEqual(['E:\\a.ts', 'E:\\b.ts'])
    expect(dialogCalls[1]?.arity).toBe(1)

    expect(await osBridge.pickFiles(hiddenParent)).toEqual(['E:\\a.ts', 'E:\\b.ts'])
    expect(dialogCalls[2]?.arity).toBe(1)

    nextResult = { canceled: true, filePaths: [] }
    expect(await osBridge.pickFiles(visibleParent)).toEqual([])
  })

  it('renders @ trigger button, ComposerFileMentionMenu states, and ComposerMentionChips', async () => {
    const agentPanelPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const menuModPath = '../packages/builtin-plugins/src/plugin-agent/ComposerFileMentionMenu.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { AgentPanel } = (await import(agentPanelPath)) as {
      AgentPanel: React.FC<{
        rpc: {
          invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
          on<T = unknown>(event: string, handler: (payload: T) => void): () => void
        }
        onClose: () => void
      }>
    }
    const { ComposerFileMentionMenu, ComposerMentionChips } = (await import(menuModPath)) as {
      ComposerFileMentionMenu: React.FC<{
        open: boolean
        query: string
        entries: readonly AgentFileSuggestionEntry[]
        activeIndex: number
        loading: boolean
        error: string | null
        rootPath: string
        isWorkspaceScoped: boolean
        workspaceName?: string
        onHoverIndex: (idx: number) => void
        onSelectEntry: (entry: AgentFileSuggestionEntry) => void
        onBrowseLocalFiles?: () => void
        onRetry?: () => void
      }>
      ComposerMentionChips: React.FC<{
        tokens: readonly ParsedFileMentionToken[]
        disabled?: boolean
        onRemove: (token: ParsedFileMentionToken) => void
      }>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const mockRpc = {
      invoke: async <T = unknown>() => null as T,
      on: () => () => undefined,
    }

    const panelHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, { rpc: mockRpc, onClose: () => undefined })
      )
    )
    expect(panelHtml).toContain('data-composer-at-trigger="true"')
    expect(panelHtml).toContain('输入指令，键入 @ 引用文件，或 / 查看可用命令...')

    const menuZhHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ComposerFileMentionMenu, {
          open: true,
          query: 'app',
          entries: [
            { path: 'src/app', kind: 'directory' },
            { path: 'src/app/Panel.tsx', kind: 'file' },
          ],
          activeIndex: 0,
          loading: false,
          error: null,
          rootPath: 'E:/Project/demo',
          isWorkspaceScoped: true,
          workspaceName: 'demo',
          onHoverIndex: () => undefined,
          onSelectEntry: () => undefined,
          onBrowseLocalFiles: () => undefined,
        })
      )
    )
    expect(menuZhHtml).toContain('data-composer-file-mention-menu="true"')
    expect(menuZhHtml).toContain('data-file-mention-browse="true"')
    expect(menuZhHtml).toContain('data-file-mention-option="src/app"')
    expect(menuZhHtml).toContain('data-file-mention-kind="directory"')
    expect(menuZhHtml).toContain('目录')
    expect(menuZhHtml).toContain('Tab')
    expect(menuZhHtml).toContain('浏览本地文件…')

    const menuEnLoadingHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'en-US' },
        React.createElement(ComposerFileMentionMenu, {
          open: true,
          query: 'x',
          entries: [],
          activeIndex: 0,
          loading: true,
          error: null,
          rootPath: '',
          isWorkspaceScoped: false,
          onHoverIndex: () => undefined,
          onSelectEntry: () => undefined,
          onBrowseLocalFiles: () => undefined,
        })
      )
    )
    expect(menuEnLoadingHtml).toContain('data-file-mention-status="loading"')
    expect(menuEnLoadingHtml).toContain('Searching files…')
    expect(menuEnLoadingHtml).toContain('Local files (no workspace bound)')
    expect(menuEnLoadingHtml).toContain('Browse…')

    const menuEmptyHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'en-US' },
        React.createElement(ComposerFileMentionMenu, {
          open: true,
          query: 'nope',
          entries: [],
          activeIndex: 0,
          loading: false,
          error: null,
          rootPath: 'E:/Project/demo',
          isWorkspaceScoped: true,
          onHoverIndex: () => undefined,
          onSelectEntry: () => undefined,
        })
      )
    )
    expect(menuEmptyHtml).toContain('data-file-mention-status="empty"')
    expect(menuEmptyHtml).toContain('No matching files or directories')

    const menuErrorHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ComposerFileMentionMenu, {
          open: true,
          query: 'err',
          entries: [],
          activeIndex: 0,
          loading: false,
          error: '搜索失败',
          rootPath: 'E:/Project/demo',
          isWorkspaceScoped: true,
          onHoverIndex: () => undefined,
          onSelectEntry: () => undefined,
          onRetry: () => undefined,
        })
      )
    )
    expect(menuErrorHtml).toContain('data-file-mention-status="error"')
    expect(menuErrorHtml).toContain('搜索失败')
    expect(menuErrorHtml).toContain('重试')

    const chipsTokens = extractFileMentionTokens('看下 @"src/components/Panel.tsx" 和 @"README.md"')
    const chipsHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(ComposerMentionChips, {
          tokens: chipsTokens,
          onRemove: () => undefined,
        })
      )
    )
    expect(chipsHtml).toContain('data-composer-mention-chips="true"')
    expect(chipsHtml).toContain('data-composer-mention-chip="src/components/Panel.tsx"')
    expect(chipsHtml).toContain('title="src/components/Panel.tsx"')
    expect(chipsHtml).toContain('Panel.tsx')
    expect(chipsHtml).toContain('README.md')
  })

  it('blocks stale/loading/empty Enter and Tab in file mention menu and ignores AppData/Library fallback while expanding cwd env', async () => {
    const sampleEntries: AgentFileSuggestionEntry[] = [
      { path: 'README.md', kind: 'file' },
      { path: 'tsconfig.json', kind: 'file' },
    ]

    // 1. Stale resolvedQuery during 120ms debounce: Enter / Tab must NOT select old entry or send
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'tsconfig',
        cwd: 'E:/demo',
        resolvedQuery: '',
        resolvedCwd: 'E:/demo',
        loading: false,
        entries: sampleEntries,
        activeIndex: 0,
        key: 'Enter',
      })
    ).toEqual({ type: 'prevent-only' })
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'tsconfig',
        cwd: 'E:/demo',
        resolvedQuery: '',
        resolvedCwd: 'E:/demo',
        loading: false,
        entries: sampleEntries,
        activeIndex: 0,
        key: 'Tab',
      })
    ).toEqual({ type: 'prevent-only' })

    // 2. Loading or empty entries: Enter / Tab prevent-only, Shift+Enter passthrough, Escape dismiss
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'missing',
        cwd: 'E:/demo',
        resolvedQuery: 'missing',
        resolvedCwd: 'E:/demo',
        loading: false,
        entries: [],
        activeIndex: 0,
        key: 'Enter',
      })
    ).toEqual({ type: 'prevent-only' })
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'missing',
        cwd: 'E:/demo',
        resolvedQuery: 'missing',
        resolvedCwd: 'E:/demo',
        loading: true,
        entries: [],
        activeIndex: 0,
        key: 'Tab',
      })
    ).toEqual({ type: 'prevent-only' })
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'missing',
        cwd: 'E:/demo',
        resolvedQuery: 'missing',
        resolvedCwd: 'E:/demo',
        loading: true,
        entries: [],
        activeIndex: 0,
        key: 'Enter',
        shiftKey: true,
      })
    ).toEqual({ type: 'passthrough' })
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'missing',
        cwd: 'E:/demo',
        resolvedQuery: 'missing',
        resolvedCwd: 'E:/demo',
        loading: true,
        entries: [],
        activeIndex: 0,
        key: 'Escape',
      })
    ).toEqual({ type: 'dismiss' })

    // 3. Fresh matching resolvedQuery + resolvedCwd + entries
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'ts',
        cwd: 'E:/demo',
        resolvedQuery: 'ts',
        resolvedCwd: 'E:/demo',
        loading: false,
        entries: sampleEntries,
        activeIndex: 0,
        key: 'ArrowDown',
      })
    ).toEqual({ type: 'move', nextIndex: 1 })
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'ts',
        cwd: 'E:/demo',
        resolvedQuery: 'ts',
        resolvedCwd: 'E:/demo',
        loading: false,
        entries: sampleEntries,
        activeIndex: 1,
        key: 'ArrowUp',
      })
    ).toEqual({ type: 'move', nextIndex: 0 })
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'ts',
        cwd: 'E:/demo',
        resolvedQuery: 'ts',
        resolvedCwd: 'E:/demo',
        loading: false,
        entries: sampleEntries,
        activeIndex: 1,
        key: 'Enter',
      })
    ).toEqual({ type: 'select', entry: sampleEntries[1] })
    expect(
      resolveFileMentionKeyAction({
        menuOpen: true,
        query: 'ts',
        cwd: 'E:/demo',
        resolvedQuery: 'ts',
        resolvedCwd: 'E:/demo',
        loading: false,
        entries: sampleEntries,
        activeIndex: 0,
        key: 'Tab',
      })
    ).toEqual({ type: 'select', entry: sampleEntries[0] })

    // 4. AppData ignored globally; Library ignored only in unbound fallback, not bound workspaces
    expect(IGNORED_DIRECTORY_NAMES.has('appdata')).toBe(true)
    expect(HOME_FALLBACK_IGNORED_DIRECTORY_NAMES.has('appdata')).toBe(true)
    expect(HOME_FALLBACK_IGNORED_DIRECTORY_NAMES.has('library')).toBe(true)

    const rootDir = await makeTempDir('sa-p27-ignore-')
    await fsp.mkdir(path.join(rootDir, 'AppData', 'Local'), { recursive: true })
    await fsp.mkdir(path.join(rootDir, 'Library', 'Caches'), { recursive: true })
    await fsp.mkdir(path.join(rootDir, 'src'), { recursive: true })
    await fsp.writeFile(path.join(rootDir, 'AppData', 'Local', 'noise.txt'), 'noise')
    await fsp.writeFile(path.join(rootDir, 'Library', 'Caches', 'lib-file.ts'), 'lib')
    await fsp.writeFile(path.join(rootDir, 'src', 'keep.ts'), 'keep')

    const fallbackResults = await searchDirectoryEntries({
      root: rootDir,
      query: '',
      pathFormat: 'relative',
      extraIgnoredDirectoryNames: Array.from(HOME_FALLBACK_IGNORED_DIRECTORY_NAMES),
      respectGitIgnore: false,
    })
    expect(fallbackResults.map((e) => e.path)).toEqual(['src'])

    const fallbackQuery = await searchDirectoryEntries({
      root: rootDir,
      query: 'lib-file',
      pathFormat: 'relative',
      extraIgnoredDirectoryNames: Array.from(HOME_FALLBACK_IGNORED_DIRECTORY_NAMES),
      respectGitIgnore: false,
    })
    expect(fallbackQuery).toEqual([])

    const envKey = 'SA_P27_TEST_WS_DIR'
    const prevEnv = process.env[envKey]
    process.env[envKey] = rootDir
    try {
      const boundRes = await searchWorkspaceFileSuggestions({
        cwd: `\${${envKey}}`,
        query: 'lib-file',
      })
      expect(boundRes.entries.map((e) => e.path)).toEqual(['Library/Caches/lib-file.ts'])
    } finally {
      if (prevEnv === undefined) delete process.env[envKey]
      else process.env[envKey] = prevEnv
    }
  })
})
