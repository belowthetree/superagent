import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeVirtualWindow,
  createInitialExplorerDeck,
  getParentDirPath,
  getPathBreadcrumbs,
  isDriveRootPath,
  isValidEntryName,
  normalizeFsPath,
  reduceExplorerDeck,
  resolveVisibleSelectedEntry,
  sortAndFilterExplorerEntries,
  toFsPathKey,
  type ExplorerEntry,
} from '@superagent/shared'
import {
  ConfigPatchService,
  IpcGatewayService,
  OSBridgeService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { FileExplorerService, WindowManagerService } from '@superagent/builtin-plugins/host'
import {
  createCommandsProvider,
  type SpotlightSearchContext,
} from '../packages/builtin-plugins/src/plugin-launcher/providers'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Phase 11.1: explorer path utils & pure deck/3-pane reducer', () => {
  it('handles Windows/POSIX path normalization, roots, parents, breadcrumbs, and name validation', () => {
    expect(normalizeFsPath('e:/Project/superagent/')).toBe('E:\\Project\\superagent')
    expect(normalizeFsPath('c:')).toBe('C:\\')
    expect(isDriveRootPath('C:\\')).toBe(true)
    expect(isDriveRootPath('/')).toBe(true)
    expect(isDriveRootPath('E:\\Project')).toBe(false)

    expect(getParentDirPath('E:\\Project\\superagent')).toBe('E:\\Project')
    expect(getParentDirPath('E:\\Project')).toBe('E:\\')
    expect(getParentDirPath('E:\\')).toBeNull()
    expect(getParentDirPath('/home/user/docs')).toBe('/home/user')
    expect(getParentDirPath('/')).toBeNull()

    expect(getPathBreadcrumbs('E:\\Project\\superagent')).toEqual([
      { label: 'E:', path: 'E:\\' },
      { label: 'Project', path: 'E:\\Project' },
      { label: 'superagent', path: 'E:\\Project\\superagent' },
    ])
    expect(getPathBreadcrumbs('\\\\fileserver\\share\\docs\\2026')).toEqual([
      { label: '\\\\fileserver\\share', path: '\\\\fileserver\\share' },
      { label: 'docs', path: '\\\\fileserver\\share\\docs' },
      { label: '2026', path: '\\\\fileserver\\share\\docs\\2026' },
    ])
    expect(toFsPathKey('e:/Project/SuperAgent/')).toBe('e:\\project\\superagent')

    expect(isValidEntryName('notes.md')).toBe(true)
    expect(isValidEntryName('新建文件夹')).toBe(true)
    expect(isValidEntryName('')).toBe(false)
    expect(isValidEntryName('..')).toBe(false)
    expect(isValidEntryName('a/b')).toBe(false)
    expect(isValidEntryName('a\\b')).toBe(false)
    expect(isValidEntryName('bad:name')).toBe(false)
    expect(isValidEntryName('CON')).toBe(false)
    expect(isValidEntryName('trailing.')).toBe(false)
  })

  it('supports independent multi-page deck navigation, zoom, close-last-page, and 3-pane selection memory', () => {
    let deck = createInitialExplorerDeck('E:\\Work')
    expect(deck.phase).toBe('deck')
    expect(deck.pages).toHaveLength(1)

    // 推进目录并记住选择
    deck = reduceExplorerDeck(deck, { type: 'select-entry', path: 'E:\\Work\\alpha' }).state
    deck = reduceExplorerDeck(deck, { type: 'navigate-dir', dirPath: 'E:\\Work\\alpha' }).state
    expect(deck.pages[0].currentPath).toBe('E:\\Work\\alpha')

    // 返回上级后高亮原目录
    deck = reduceExplorerDeck(deck, { type: 'go-parent' }).state
    expect(deck.pages[0].currentPath).toBe('E:\\Work')
    expect(deck.pages[0].selectedPath).toBe('E:\\Work\\alpha')

    // 在磁盘根目录按返回上级自动将焦点转入最左侧磁盘树
    deck = reduceExplorerDeck(deck, { type: 'navigate-dir', dirPath: 'E:\\' }).state
    deck = reduceExplorerDeck(deck, { type: 'go-parent' }).state
    expect(deck.pages[0].focusPane).toBe('tree')

    // 独立文件牌堆新建页、翻页、放大与关闭
    deck = reduceExplorerDeck(deck, { type: 'add-page', initialPath: 'D:\\Docs' }).state
    expect(deck.pages).toHaveLength(2)
    expect(deck.activePageIndex).toBe(1)

    // Windows 大小写不同路径共享 selectionByDir 光标记忆
    deck = reduceExplorerDeck(deck, { type: 'select-entry', path: 'D:\\Docs\\Plan.md' }).state
    deck = reduceExplorerDeck(deck, { type: 'navigate-dir', dirPath: 'E:\\Other' }).state
    deck = reduceExplorerDeck(deck, { type: 'navigate-dir', dirPath: 'd:/docs' }).state
    expect(deck.pages[1].selectedPath).toBe('D:\\Docs\\Plan.md')

    deck = reduceExplorerDeck(deck, { type: 'deck-expand' }).state
    expect(deck.phase).toBe('expanded')

    // 放大态按左翻页恢复为 deck 并切到第 0 页
    deck = reduceExplorerDeck(deck, { type: 'deck-nav', dir: 'l' }).state
    expect(deck.phase).toBe('deck')
    expect(deck.activePageIndex).toBe(0)

    const closeFirst = reduceExplorerDeck(deck, { type: 'close-page' })
    expect(closeFirst.shouldCloseWindow).toBe(false)
    expect(closeFirst.state.pages).toHaveLength(1)

    const closeLast = reduceExplorerDeck(closeFirst.state, { type: 'close-page' })
    expect(closeLast.shouldCloseWindow).toBe(true)
  })

  it('clamps virtual list window, filters selected entry strictly, and sorts asc/desc', () => {
    // 长列表（1000 项，scrollTop = 15000）切短列表（3 项）时必须钳制滚动偏移并返回可见项
    const shortWin = computeVirtualWindow(3, 30, 400, 15000, 8)
    expect(shortWin.totalHeight).toBe(90)
    expect(shortWin.effectiveScrollTop).toBe(0)
    expect(shortWin.startIdx).toBe(0)
    expect(shortWin.endIdx).toBe(3)

    const entries: ExplorerEntry[] = [
      { name: 'z-dir', path: 'E:\\Demo\\z-dir', isDir: true, isHidden: false, size: 0, mtimeMs: 100, ext: '' },
      { name: 'old-big.bin', path: 'E:\\Demo\\old-big.bin', isDir: false, isHidden: false, size: 900, mtimeMs: 10, ext: '.bin' },
      { name: 'new-small.txt', path: 'E:\\Demo\\new-small.txt', isDir: false, isHidden: false, size: 20, mtimeMs: 500, ext: '.txt' },
      { name: '.secret', path: 'E:\\Demo\\.secret', isDir: false, isHidden: true, size: 5, mtimeMs: 999, ext: '' },
    ]

    const byMtimeDesc = sortAndFilterExplorerEntries(entries, {
      filterQuery: '',
      sortBy: 'mtime',
      sortDir: 'desc',
      showHidden: false,
    })
    expect(byMtimeDesc.map((e) => e.name)).toEqual(['z-dir', 'new-small.txt', 'old-big.bin'])

    const bySizeAsc = sortAndFilterExplorerEntries(entries, {
      filterQuery: '',
      sortBy: 'size',
      sortDir: 'asc',
      showHidden: false,
    })
    expect(bySizeAsc.map((e) => e.name)).toEqual(['z-dir', 'new-small.txt', 'old-big.bin'])

    const filtered = sortAndFilterExplorerEntries(entries, {
      filterQuery: 'new-small',
      sortBy: 'name',
      sortDir: 'asc',
      showHidden: false,
    })
    expect(resolveVisibleSelectedEntry(filtered, 'E:\\Demo\\old-big.bin')).toBeNull()
    expect(resolveVisibleSelectedEntry(filtered, 'e:/demo/NEW-SMALL.txt')?.name).toBe('new-small.txt')
  })
})

describe('Phase 11.1/11.2: FileExplorerService & Win+E mode gating', () => {
  it('lists directories with sorting/cache invalidation, previews text/svg/binary safely, and guards mutations', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p11-exp-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')
    const root = path.join(dir, 'fs-root')
    await fsp.mkdir(path.join(root, 'b-folder'), { recursive: true })
    await fsp.mkdir(path.join(root, 'a-folder'), { recursive: true })
    await fsp.writeFile(path.join(root, 'readme.md'), '# Parchment\nHello world', 'utf8')
    await fsp.writeFile(path.join(root, '.hidden'), 'secret', 'utf8')
    await fsp.writeFile(path.join(root, 'big.txt'), 'A'.repeat(70 * 1024), 'utf8')
    await fsp.writeFile(path.join(root, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]))
    await fsp.writeFile(path.join(root, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: false,
      isLivenessTest: false,
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    const osBridge = new OSBridgeService(ctx)
    const trashSpy = vi.spyOn(osBridge, 'trashItem').mockResolvedValue(true)
    const explorer = new FileExplorerService(ctx)

    // 文件夹优先排序且默认隐藏点文件
    const listing = await explorer.listDir(root)
    expect(listing.error).toBeUndefined()
    expect(listing.entries.slice(0, 2).map((e) => e.name)).toEqual(['a-folder', 'b-folder'])
    expect(listing.entries.some((e) => e.name === '.hidden')).toBe(false)

    // 开启 showHidden 可见点文件
    const withHidden = await explorer.listDir(root, { showHidden: true })
    expect(withHidden.entries.some((e) => e.name === '.hidden')).toBe(true)

    // 缺失目录优雅返回 error
    const missing = await explorer.listDir(path.join(root, 'does-not-exist'))
    expect(missing.error).toBeTruthy()
    expect(missing.entries).toEqual([])

    // 文本超过 64 KB 自动截断，Markdown 识别正确
    const mdPreview = await explorer.previewFile(path.join(root, 'readme.md'))
    expect(mdPreview.kind).toBe('markdown')
    expect(mdPreview.content).toContain('Parchment')

    const bigPreview = await explorer.previewFile(path.join(root, 'big.txt'))
    expect(bigPreview.kind).toBe('text')
    expect(bigPreview.truncated).toBe(true)
    expect(bigPreview.content?.length).toBe(64 * 1024)

    // SVG 严格以 image/svg+xml 返回供前端 <img> 隔离渲染
    const svgPreview = await explorer.previewFile(path.join(root, 'icon.svg'))
    expect(svgPreview.kind).toBe('image')
    expect(svgPreview.mimeType).toBe('image/svg+xml')
    expect(svgPreview.dataUrl?.startsWith('data:image/svg+xml;base64,')).toBe(true)

    // 二进制文件降级为档案卡
    const binPreview = await explorer.previewFile(path.join(root, 'bin.dat'))
    expect(binPreview.kind).toBe('binary')

    // 拒绝非法路径穿越名称
    const badMkdir = await explorer.mkdir(root, '../escape')
    expect(badMkdir.ok).toBe(false)
    const badRename = await explorer.rename(path.join(root, 'readme.md'), 'a/b.md')
    expect(badRename.ok).toBe(false)

    // 新建文件夹自动失效缓存并可见
    const mk = await explorer.mkdir(root, 'new-dir')
    expect(mk.ok).toBe(true)
    const afterMk = await explorer.listDir(root)
    expect(afterMk.entries.some((e) => e.name === 'new-dir')).toBe(true)

    // 重命名
    const rn = await explorer.rename(mk.path!, 'renamed-dir')
    expect(rn.ok).toBe(true)
    const afterRn = await explorer.listDir(root)
    expect(afterRn.entries.some((e) => e.name === 'renamed-dir')).toBe(true)

    // 移至回收站走 osBridge.trashItem
    const tr = await explorer.trash(rn.path!)
    expect(tr.ok).toBe(true)
    expect(trashSpy).toHaveBeenCalledTimes(1)
  })

  it('preserves directories when truncating, cascades cache invalidation, and consumes pendingOpenPath atomically', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p11-cache-'))
    tempDirs.push(dir)
    const root = path.join(dir, 'fs-root')
    const subDir = path.join(root, 'sub')
    const nestedDir = path.join(subDir, 'nested')
    await fsp.mkdir(nestedDir, { recursive: true })
    await fsp.writeFile(path.join(root, '00-a.txt'), '1', 'utf8')
    await fsp.writeFile(path.join(root, '01-b.txt'), '2', 'utf8')
    await fsp.writeFile(path.join(root, '02-c.txt'), '3', 'utf8')
    await fsp.mkdir(path.join(root, 'zzz-folder'), { recursive: true })
    await fsp.writeFile(path.join(nestedDir, 'hello.txt'), 'v1', 'utf8')

    let pendingPath: string | null = nestedDir
    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: false,
      isLivenessTest: false,
      consumeExplorerPendingPath: () => {
        const p = pendingPath
        pendingPath = null
        return p
      },
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    const osBridge = new OSBridgeService(ctx)
    vi.spyOn(osBridge, 'trashItem').mockResolvedValue(true)
    const explorer = new FileExplorerService(ctx)

    // 截断时必须先按目录优先排序，保证 zzz-folder 不会被排在前面的文件挤掉
    const truncated = await explorer.listDir(root, { maxEntries: 3 })
    expect(truncated.truncated).toBe(true)
    expect(truncated.entries.some((e) => e.name === 'zzz-folder' && e.isDir)).toBe(true)

    // 预热 sub 与 sub/nested 缓存后重命名 sub，必须级联失效 sub/nested 缓存
    const cachedNested = await explorer.listDir(nestedDir)
    expect(cachedNested.entries.map((e) => e.name)).toEqual(['hello.txt'])
    await explorer.listDir(subDir)
    const renamed = await explorer.rename(subDir, 'sub-renamed')
    expect(renamed.ok).toBe(true)
    const afterRenameNested = await explorer.listDir(nestedDir)
    expect(afterRenameNested.error).toBeTruthy()

    // 再次预热并模拟 trash 后同样级联失效子目录缓存
    const renamedNested = path.join(renamed.path!, 'nested')
    const cachedRenamedNested = await explorer.listDir(renamedNested)
    expect(cachedRenamedNested.entries.map((e) => e.name)).toEqual(['hello.txt'])
    const trashed = await explorer.trash(renamed.path!)
    expect(trashed.ok).toBe(true)
    await fsp.rm(renamed.path!, { recursive: true, force: true })
    const afterTrashNested = await explorer.listDir(renamedNested)
    expect(afterTrashNested.error).toBeTruthy()

    // getState() 不消费 pendingOpenPath，consumePending=true 时原子消费一次
    const peek = explorer.getState()
    expect(peek.pendingOpenPath).toBeUndefined()
    const firstConsume = explorer.getState({ consumePending: true })
    expect(firstConsume.pendingOpenPath).toBe(nestedDir)
    const secondConsume = explorer.getState({ consumePending: true })
    expect(secondConsume.pendingOpenPath).toBeNull()
  })

  it('caches file icons by extension for non-executable files, isolates executables, and enforces LRU cap', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p11-icon-'))
    tempDirs.push(dir)
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: false,
      isLivenessTest: false,
    })
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    const osBridge = new OSBridgeService(ctx)
    const extractSpy = vi
      .spyOn(osBridge as unknown as { tryExtractFileIcon: (p: string) => Promise<string | null> }, 'tryExtractFileIcon')
      .mockImplementation(async (p: string) => `data:image/png;base64,${Buffer.from(p).toString('base64')}`)

    const pdf1 = await osBridge.getFileIconDataUrl('C:\\Docs\\a.pdf')
    const pdf2 = await osBridge.getFileIconDataUrl('D:\\Archive\\b.PDF')
    expect(pdf1).toBe(pdf2)
    expect(extractSpy).toHaveBeenCalledTimes(1)

    const exe1 = await osBridge.getFileIconDataUrl('C:\\Apps\\one.exe')
    const exe2 = await osBridge.getFileIconDataUrl('C:\\Apps\\two.exe')
    expect(exe1).not.toBe(exe2)
    expect(extractSpy).toHaveBeenCalledTimes(3)

    for (let i = 0; i < 520; i++) {
      await osBridge.getFileIconDataUrl(`C:\\Apps\\tool-${i}.exe`)
    }
    const cache = (osBridge as unknown as { iconCache: Map<string, string | null> }).iconCache
    expect(cache.size).toBe(512)
    expect(cache.has('file-ext:.pdf')).toBe(false)
    expect(cache.has('file:c:\\apps\\tool-519.exe')).toBe(true)
  })

  it('enables Win+E only in agent-deck mode when plugin-file-explorer is active and closes deck on mode exit', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p11-wm-'))
    tempDirs.push(dir)
    let explorerOpen = false
    const closeSpy = vi.fn(() => {
      explorerOpen = false
    })

    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: false,
      isLivenessTest: false,
      isExplorerPluginEnabled: () => true,
      isExplorerDeckOpen: () => explorerOpen,
      closeExplorerDeck: closeSpy,
      toggleExplorerDeck: () => {
        explorerOpen = !explorerOpen
        return explorerOpen
      },
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    const configPatch = new ConfigPatchService(ctx)
    const osBridge = new OSBridgeService(ctx)
    vi.spyOn(osBridge, 'listOpenWindows').mockReturnValue([])
    vi.spyOn(osBridge, 'applyWindowRectsBatch').mockImplementation((placements) => ({
      applied: placements.map((p) => p.hwnd),
      failed: [],
    }))
    vi.spyOn(osBridge, 'applyWindowStackBatch').mockImplementation((placements) => ({
      applied: placements.map((p) => p.hwnd),
      failed: [],
    }))
    vi.spyOn(osBridge, 'focusWindow').mockReturnValue(true)
    new FileExplorerService(ctx)
    const wm = new WindowManagerService(ctx, { initialMode: 'agent-deck' })

    wm.syncTilingHotkeys()
    if (process.platform === 'win32') {
      expect(osBridge.isWinEHotkeysEnabled()).toBe(true)
    }

    // 运行期禁用 plugin-file-explorer 时应自动关闭文件牌堆并下发 wine-pause
    explorerOpen = true
    await configPatch.setPluginEnabled('plugin-file-explorer', false)
    const waitFor = async (fn: () => boolean) => {
      const deadline = Date.now() + 500
      while (Date.now() < deadline && !fn()) {
        await new Promise((r) => setTimeout(r, 10))
      }
    }
    await waitFor(() => closeSpy.mock.calls.length === 1 && !osBridge.isWinEHotkeysEnabled())
    expect(closeSpy).toHaveBeenCalledTimes(1)
    if (process.platform === 'win32') {
      expect(osBridge.isWinEHotkeysEnabled()).toBe(false)
    }

    // 重新启用后恢复 Win+E
    await configPatch.setPluginEnabled('plugin-file-explorer', true)
    await waitFor(() => process.platform !== 'win32' || osBridge.isWinEHotkeysEnabled())
    if (process.platform === 'win32') {
      expect(osBridge.isWinEHotkeysEnabled()).toBe(true)
    }

    explorerOpen = true
    await wm.setMode('tiling')
    if (process.platform === 'win32') {
      expect(osBridge.isWinEHotkeysEnabled()).toBe(false)
    }
    expect(closeSpy).toHaveBeenCalledTimes(2)

    await wm.setMode('free')
    if (process.platform === 'win32') {
      expect(osBridge.isWinEHotkeysEnabled()).toBe(false)
    }
    wm.dispose()
  })

  it('shows Spotlight file-explorer command only in agent-deck mode when plugin is enabled', () => {
    const provider = createCommandsProvider()
    const makeCtx = (
      layoutMode: SpotlightSearchContext['layoutMode'],
      withToggle: boolean
    ): SpotlightSearchContext => ({
      query: '',
      trimmedQuery: '',
      lowerQuery: '',
      apps: [],
      matchedApps: [],
      resolvedIcons: {},
      windows: [],
      fileResults: [],
      plugins: [],
      layoutMode,
      actions: {
        onClose: vi.fn(),
        onLaunchApp: vi.fn(),
        onFocusWindow: vi.fn(),
        onOpenAgent: vi.fn(),
        onToggleExplorer: withToggle ? vi.fn() : undefined,
        onOpenSwitcher: vi.fn(),
        onToggleAltTabHook: vi.fn(),
        onToggleEditMode: vi.fn(),
        onOpenHealth: vi.fn(),
        onAttachToggle: vi.fn(),
      },
    })

    expect(
      provider.search(makeCtx('agent-deck', true)).some((i) => i.id === 'cmd:file-explorer')
    ).toBe(true)
    expect(
      provider.search(makeCtx('agent-deck', false)).some((i) => i.id === 'cmd:file-explorer')
    ).toBe(false)
    expect(
      provider.search(makeCtx('tiling', true)).some((i) => i.id === 'cmd:file-explorer')
    ).toBe(false)
  })

  it('supports createFile, clipboard copy/cut/paste with collision & self-descendant guards, and zip round-trip under isSmokeTest', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p11-ops-'))
    tempDirs.push(dir)
    const root = path.join(dir, 'fs-root')
    const subDir = path.join(root, 'sub')
    const nestedDir = path.join(subDir, 'nested')
    await fsp.mkdir(nestedDir, { recursive: true })

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: true,
      isLivenessTest: false,
    })
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new OSBridgeService(ctx)
    const explorer = new FileExplorerService(ctx)

    // createFile
    const badFile = await explorer.createFile(root, 'a/b.txt')
    expect(badFile.ok).toBe(false)
    const created = await explorer.createFile(root, 'notes.txt')
    expect(created.ok).toBe(true)
    const dup = await explorer.createFile(root, 'notes.txt')
    expect(dup.ok).toBe(false)
    await fsp.writeFile(created.path!, 'hello zip & paste', 'utf8')

    // copy + paste same folder -> collision suffix
    await explorer.setFileClipboard('copy', [created.path!])
    expect((await explorer.getFileClipboard()).effect).toBe('copy')
    const copy1 = await explorer.pasteFiles(root)
    expect(copy1.ok).toBe(true)
    expect(path.basename(copy1.paths[0])).toBe('notes - 副本.txt')
    const copy2 = await explorer.pasteFiles(root)
    expect(copy2.ok).toBe(true)
    expect(path.basename(copy2.paths[0])).toBe('notes - 副本 (2).txt')

    // copy + paste into subfolder -> keeps original name
    const copySub = await explorer.pasteFiles(subDir)
    expect(copySub.ok).toBe(true)
    expect(path.basename(copySub.paths[0])).toBe('notes.txt')

    // cut folder into self / descendant -> rejected
    await explorer.setFileClipboard('cut', [subDir])
    const intoSelf = await explorer.pasteFiles(subDir)
    expect(intoSelf.ok).toBe(false)
    const intoDesc = await explorer.pasteFiles(nestedDir)
    expect(intoDesc.ok).toBe(false)

    // cut file into same dir -> no-op success; then cut into nested -> moves & clears clipboard
    await explorer.setFileClipboard('cut', [copy2.paths[0]])
    const sameDirCut = await explorer.pasteFiles(root)
    expect(sameDirCut.ok).toBe(true)
    expect((await explorer.getFileClipboard()).effect).toBe('none')

    await explorer.setFileClipboard('cut', [copy2.paths[0]])
    const moved = await explorer.pasteFiles(nestedDir)
    expect(moved.ok).toBe(true)
    expect(moved.paths[0]).toBe(normalizeFsPath(path.join(nestedDir, 'notes - 副本 (2).txt')))
    expect((await explorer.getFileClipboard()).effect).toBe('none')
    await expect(fsp.access(copy2.paths[0])).rejects.toThrow()
    expect(await fsp.readFile(moved.paths[0], 'utf8')).toBe('hello zip & paste')

    // zip round-trip via tar.exe / fallback
    const zipped = await explorer.compressToZip([created.path!])
    expect(zipped.ok).toBe(true)
    expect(zipped.path?.toLowerCase().endsWith('.zip')).toBe(true)
    const extracted = await explorer.extractZip(zipped.path!)
    expect(extracted.ok).toBe(true)
    expect(await fsp.readFile(path.join(extracted.path!, 'notes.txt'), 'utf8')).toBe(
      'hello zip & paste'
    )
  })

  it('renders Windows 11 ExplorerContextMenu for file, zip, folder, and background in zh-CN and en-US', async () => {
    const ctxModPath: string = '../packages/builtin-plugins/src/plugin-file-explorer/ExplorerContextMenu'
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const [{ ExplorerContextMenu }, { I18nProvider }] = await Promise.all([
      import(ctxModPath) as Promise<{ ExplorerContextMenu: React.FC<Record<string, unknown>> }>,
      import(i18nModPath) as Promise<{
        I18nProvider: React.FC<{ locale: 'zh-CN' | 'en-US'; children?: React.ReactNode }>
      }>,
    ])
    const noop = () => undefined
    const baseProps = {
      x: 100,
      y: 120,
      screenX: 200,
      screenY: 220,
      canPaste: true,
      sortBy: 'name' as const,
      sortDir: 'asc' as const,
      showHidden: false,
      onClose: noop,
      onOpen: noop,
      onOpenInNewTab: noop,
      onOpenWith: noop,
      onOpenInTerminal: noop,
      onReveal: noop,
      onCut: noop,
      onCopy: noop,
      onCopyPath: noop,
      onPaste: noop,
      onRename: noop,
      onDelete: noop,
      onCompress: noop,
      onExtract: noop,
      onProperties: noop,
      onShowNativeMenu: noop,
      onSort: noop,
      onToggleHidden: noop,
      onRefresh: noop,
      onNewFolder: noop,
      onNewTextFile: noop,
      onSendToAgent: noop,
    }
    const render = (
      locale: 'zh-CN' | 'en-US',
      target:
        | { kind: 'entry'; entry: ExplorerEntry; parentDir: string }
        | { kind: 'background'; dirPath: string }
    ) =>
      renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { locale },
          React.createElement(ExplorerContextMenu, { ...baseProps, target })
        )
      )

    const fileEntry: ExplorerEntry = {
      name: 'notes.txt',
      path: 'C:\\Demo\\notes.txt',
      isDir: false,
      isHidden: false,
      size: 12,
      mtimeMs: 1,
      ext: '.txt',
    }
    const zipEntry: ExplorerEntry = {
      ...fileEntry,
      name: 'bundle.zip',
      path: 'C:\\Demo\\bundle.zip',
      ext: '.zip',
    }
    const dirEntry: ExplorerEntry = {
      ...fileEntry,
      name: 'docs',
      path: 'C:\\Demo\\docs',
      isDir: true,
      ext: '',
    }

    const fileZh = render('zh-CN', { kind: 'entry', entry: fileEntry, parentDir: 'C:\\Demo' })
    expect(fileZh).toContain('打开方式…')
    expect(fileZh).toContain('剪切')
    expect(fileZh).toContain('复制文件地址')
    expect(fileZh).toContain('压缩为 ZIP 文件')
    expect(fileZh).not.toContain('全部解压缩')
    expect(fileZh).toContain('属性')
    expect(fileZh).toContain('显示更多选项')

    const zipZh = render('zh-CN', { kind: 'entry', entry: zipEntry, parentDir: 'C:\\Demo' })
    expect(zipZh).toContain('全部解压缩')

    const dirEn = render('en-US', { kind: 'entry', entry: dirEntry, parentDir: 'C:\\Demo' })
    expect(dirEn).toContain('Open in new tab')
    expect(dirEn).toContain('Open in Terminal')
    expect(dirEn).toContain('Paste into folder')
    expect(dirEn).toContain('Show more options')

    const bgZh = render('zh-CN', { kind: 'background', dirPath: 'C:\\Demo' })
    expect(bgZh).toContain('排序方式')
    expect(bgZh).toContain('刷新')
    expect(bgZh).toContain('新建')
    expect(bgZh).toContain('显示隐藏文件')
    expect(bgZh).toContain('显示更多选项')

    const bgEn = render('en-US', { kind: 'background', dirPath: 'C:\\Demo' })
    expect(bgEn).toContain('Sort by')
    expect(bgEn).toContain('Refresh')
    expect(bgEn).toContain('New')
    expect(bgEn).toContain('Show hidden items')
    expect(bgEn).toContain('Properties')
  })

  it('handles curly quotes and leading-dash filenames in zip round-trip, directory junction guards, en-US copy suffix, and default Vitest Win32 safety gate', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p11-sec-'))
    tempDirs.push(dir)
    const root = path.join(dir, 'fs-root')
    const realDir = path.join(root, 'target-dir')
    const realChild = path.join(realDir, 'child')
    const linkDir = path.join(root, 'link.v1')
    await fsp.mkdir(realChild, { recursive: true })
    await fsp.symlink(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    // Vitest default safety gate blocks real native shell mutations even with isSmokeTest: false & real repoRoot
    const ctxGuard = new Context()
    ctxGuard.provide('hostDeps', {
      userdataDir: path.join(dir, 'ud-guard'),
      repoRoot: process.cwd(),
      sharedRuntimeDir: dir,
      isSmokeTest: false,
      isLivenessTest: false,
    })
    new IpcGatewayService(ctxGuard)
    new ConfigPatchService(ctxGuard)
    new OSBridgeService(ctxGuard)
    const guardExplorer = new FileExplorerService(ctxGuard)

    expect(guardExplorer.openWith(path.join(root, 'a.txt')).ok).toBe(false)
    expect((await guardExplorer.openInTerminal(root)).ok).toBe(false)
    expect(guardExplorer.showProperties(root).ok).toBe(false)
    expect(
      (await guardExplorer.showNativeContextMenu({ kind: 'background', path: root, screenX: 10, screenY: 10 })).ok
    ).toBe(false)

    // Unicode curly single quote + leading dash filenames survive zip round-trip safely
    const curlyName = 'John’s Notes;(echo).txt'
    const dashName = '-dash-notes.txt'
    const curlyRes = await guardExplorer.createFile(root, curlyName)
    const dashRes = await guardExplorer.createFile(root, dashName)
    expect(curlyRes.ok).toBe(true)
    expect(dashRes.ok).toBe(true)
    await fsp.writeFile(curlyRes.path!, 'curly payload', 'utf8')
    await fsp.writeFile(dashRes.path!, 'dash payload', 'utf8')

    const zipped = await guardExplorer.compressToZip([curlyRes.path!, dashRes.path!])
    expect(zipped.ok).toBe(true)
    const extracted = await guardExplorer.extractZip(zipped.path!)
    expect(extracted.ok).toBe(true)
    expect(await fsp.readFile(path.join(extracted.path!, curlyName), 'utf8')).toBe('curly payload')
    expect(await fsp.readFile(path.join(extracted.path!, dashName), 'utf8')).toBe('dash payload')

    // Directory symlink/junction guards against self/descendant paste and keeps dotted dir name intact
    await guardExplorer.setFileClipboard('copy', [linkDir])
    const intoSelfViaLink = await guardExplorer.pasteFiles(linkDir)
    expect(intoSelfViaLink.ok).toBe(false)
    const intoRealDesc = await guardExplorer.pasteFiles(realChild)
    expect(intoRealDesc.ok).toBe(false)

    const copyLink = await guardExplorer.pasteFiles(root)
    expect(copyLink.ok).toBe(true)
    expect(path.basename(copyLink.paths[0])).toBe('link.v1 - 副本')

    // en-US localized duplicate copy suffix
    const ctxEn = new Context()
    ctxEn.provide('hostDeps', {
      userdataDir: path.join(dir, 'ud-en'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: true,
      isLivenessTest: false,
      getEffectiveLocale: () => 'en-US',
    })
    new IpcGatewayService(ctxEn)
    new ConfigPatchService(ctxEn)
    new OSBridgeService(ctxEn)
    const enExplorer = new FileExplorerService(ctxEn)
    const noteRes = await enExplorer.createFile(root, 'notes.txt')
    expect(noteRes.ok).toBe(true)
    await enExplorer.setFileClipboard('copy', [noteRes.path!])
    const enCopy1 = await enExplorer.pasteFiles(root)
    const enCopy2 = await enExplorer.pasteFiles(root)
    expect(path.basename(enCopy1.paths[0])).toBe('notes - Copy.txt')
    expect(path.basename(enCopy2.paths[0])).toBe('notes - Copy (2).txt')
  })

  it('exposes explorer.notifyReady RPC and gates FileExplorerWindow SSR markup when deferUntilInitialized is enabled', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-explorer-ready-'))
    tempDirs.push(dir)

    const createMockIpcMain = () => {
      let rpcHandler:
        | ((event: unknown, method: string, args: unknown[]) => Promise<unknown>)
        | null = null
      return {
        ipcMain: {
          handle: (
            _channel: string,
            listener: (event: unknown, method: string, args: unknown[]) => Promise<unknown>
          ) => {
            rpcHandler = listener
          },
          removeHandler: () => {
            rpcHandler = null
          },
        },
        call: (method: string, args: unknown[] = []) => {
          if (!rpcHandler) throw new Error('RPC handler not registered')
          return rpcHandler({}, method, args)
        },
      }
    }

    const wiredIpc = createMockIpcMain()
    const notifyExplorerReady = vi.fn(() => true)
    const ctxWired = new Context()
    ctxWired.provide('hostDeps', {
      userdataDir: path.join(dir, 'ud-wired'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: true,
      isLivenessTest: false,
      notifyExplorerReady,
    })
    new IpcGatewayService(ctxWired, wiredIpc.ipcMain)
    new ConfigPatchService(ctxWired)
    new OSBridgeService(ctxWired)
    const wiredExplorer = new FileExplorerService(ctxWired)

    expect(wiredExplorer.notifyReady()).toBe(true)
    expect(await wiredIpc.call('explorer.notifyReady')).toBe(true)
    expect(notifyExplorerReady).toHaveBeenCalledTimes(2)

    const unwiredIpc = createMockIpcMain()
    const ctxUnwired = new Context()
    ctxUnwired.provide('hostDeps', {
      userdataDir: path.join(dir, 'ud-unwired'),
      repoRoot: dir,
      sharedRuntimeDir: dir,
      isSmokeTest: true,
      isLivenessTest: false,
    })
    new IpcGatewayService(ctxUnwired, unwiredIpc.ipcMain)
    new ConfigPatchService(ctxUnwired)
    new OSBridgeService(ctxUnwired)
    const unwiredExplorer = new FileExplorerService(ctxUnwired)

    expect(unwiredExplorer.notifyReady()).toBe(false)
    expect(await unwiredIpc.call('explorer.notifyReady')).toBe(false)

    const explorerModPath: string =
      '../packages/builtin-plugins/src/plugin-file-explorer/FileExplorerWindow'
    const { FileExplorerWindow } = (await import(explorerModPath)) as {
      FileExplorerWindow: React.FC<Record<string, unknown>>
    }
    const mockRpc = {
      invoke: vi.fn(async () => undefined),
      on: vi.fn(() => () => undefined),
    }

    const deferredHtml = renderToStaticMarkup(
      React.createElement(FileExplorerWindow, { rpc: mockRpc, deferUntilInitialized: true })
    )
    expect(deferredHtml).toBe('')

    const defaultHtml = renderToStaticMarkup(
      React.createElement(FileExplorerWindow, { rpc: mockRpc })
    )
    expect(defaultHtml).toContain('sa-explorer-root')
    expect(defaultHtml).not.toContain('sa-explorer-scrim')

    const fs = await import('node:fs')
    const explorerSource = fs.readFileSync(
      path.resolve(process.cwd(), 'packages/builtin-plugins/src/plugin-file-explorer/FileExplorerWindow.tsx'),
      'utf8'
    )
    expect(explorerSource).toContain('Esc / Win+E')
    expect(explorerSource).toMatch(/if \(e\.key === 'Escape'\)[\s\S]*?closeExplorer\(\)/)
  })
})
