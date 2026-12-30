import { describe, expect, it, vi } from 'vitest'
import {
  dipToPhysicalPoint,
  fuzzyMatchBestScore,
  fuzzyMatches,
  fuzzyMatchScore,
  sortAndFilterExplorerEntries,
  type DisplayMetrics,
  type ExplorerEntry,
  type OsAppInfo,
  type OsWindowInfo,
} from '@superagent/shared'
import {
  createCommandsProvider,
  createWindowsProvider,
  matchSpotlightApps,
  type SpotlightSearchContext,
} from '../packages/builtin-plugins/src/plugin-launcher/providers'
import {
  CLIENT_SLASH_COMMANDS,
  filterSlashCommands,
} from '../packages/builtin-plugins/src/plugin-agent/composer-commands'

function makeBaseCtx(overrides: Partial<SpotlightSearchContext> = {}): SpotlightSearchContext {
  const query = overrides.query ?? overrides.trimmedQuery ?? ''
  return {
    query,
    trimmedQuery: query.trim(),
    lowerQuery: query.trim().toLowerCase(),
    apps: [],
    matchedApps: [],
    resolvedIcons: {},
    windows: [],
    fileResults: [],
    plugins: [],
    actions: {
      onClose: vi.fn(),
      onLaunchApp: vi.fn(),
      onFocusWindow: vi.fn(),
      onOpenAgent: vi.fn(),
      onOpenSwitcher: vi.fn(),
      onToggleAltTabHook: vi.fn(),
      onToggleEditMode: vi.fn(),
      onOpenHealth: vi.fn(),
      onAttachToggle: vi.fn(),
    },
    ...overrides,
  }
}

describe('fuzzyMatchScore core ranking & safety guards', () => {
  it('ranks exact < prefix < boundary < substring < subsequence < single-typo', () => {
    const exact = fuzzyMatchScore('chrome', 'chrome')
    const prefix = fuzzyMatchScore('chrome.exe', 'chrome')
    const boundary = fuzzyMatchScore('Google Chrome', 'chrome')
    const substr = fuzzyMatchScore('mychromeapp', 'chrome')
    const subseq = fuzzyMatchScore('Google Chrome Browser', 'gcb')
    const typo = fuzzyMatchScore('Google Chrome', 'chrmoe')

    expect(exact).toBe(0)
    expect(prefix).toBe(1)
    expect(boundary).toBeGreaterThan(prefix)
    expect(boundary).toBeLessThan(substr)
    expect(substr).toBeLessThan(subseq)
    expect(subseq).toBeLessThan(typo)
    expect(typo).toBeGreaterThanOrEqual(50)
  })

  it('supports CamelCase acronyms, Chinese subsequence, multi-token AND, and single-typo DL', () => {
    expect(fuzzyMatchScore('myFileExplorer', 'mfe')).toBeGreaterThanOrEqual(0)
    expect(fuzzyMatchScore('VisualStudioCode', 'vsc')).toBeGreaterThanOrEqual(0)
    expect(fuzzyMatchScore('文件浏览器', '文览')).toBeGreaterThanOrEqual(0)
    expect(fuzzyMatchScore('打开终端', '打端')).toBeGreaterThanOrEqual(0)

    // Multi-token AND across non-adjacent parts
    expect(fuzzyMatchScore('FileExplorerWindow.tsx', 'file win')).toBeGreaterThanOrEqual(0)
    expect(fuzzyMatchScore('FileExplorerWindow.tsx', 'win file')).toBeGreaterThanOrEqual(0)
    expect(fuzzyMatchScore('FileExplorerWindow.tsx', 'file zzz')).toBe(-1)

    // Single typo (adjacent transposition, prefix variant, deletion/substitution)
    expect(fuzzyMatchScore('Git', 'gti')).toBeGreaterThanOrEqual(50)
    expect(fuzzyMatchScore('Chrome', 'chrmoe')).toBeGreaterThanOrEqual(50)
    expect(fuzzyMatchScore('Chrome', 'chrmo')).toBeGreaterThanOrEqual(50)
    expect(fuzzyMatchScore('Explorer', 'explroer')).toBeGreaterThanOrEqual(50)
    expect(fuzzyMatchScore('Notepad', 'notepda')).toBeGreaterThanOrEqual(50)

    // Best score helper skips null/undefined
    expect(fuzzyMatchBestScore([null, undefined, 'AlphaBeta', 'Beta'], 'beta')).toBe(0)
    expect(fuzzyMatches('AlphaBeta', 'ab')).toBe(true)
  })

  it('rejects noisy false positives and math expressions', () => {
    expect(fuzzyMatchScore('Notepad', 'tr 6*7')).toBe(-1)
    expect(fuzzyMatchScore('Git', 'gix')).toBe(-1) // len=3 only allows transposition
    expect(fuzzyMatchScore('Chrome', 'chrmoe', { allowTypo: false })).toBe(-1)
    expect(
      fuzzyMatchScore('alpha xbeta gamma delta ztheta', 'xz', {
        strictTightness: true,
      })
    ).toBeGreaterThanOrEqual(0) // both word boundaries
    expect(
      fuzzyMatchScore('axbcdefghijklmnopz', 'xz', {
        strictTightness: true,
      })
    ).toBe(-1)
    expect(fuzzyMatchScore('打开终端', '打端', { strictTightness: true })).toBe(-1)
    expect(fuzzyMatchScore('', 'abc')).toBe(-1)
    expect(fuzzyMatchScore('abc', '   ')).toBe(0)
  })
})

describe('fuzzy search integration across providers & helpers', () => {
  it('matches Spotlight apps, windows, and commands fuzzily while rejecting math noise', () => {
    const apps: OsAppInfo[] = [
      { id: 'app:notepad', name: 'Notepad', path: 'notepad.exe', category: 'system' },
      { id: 'app:chrome', name: 'Google Chrome', path: 'C:\\Program Files\\Chrome\\chrome.exe', category: 'app' },
      { id: 'app:vsc', name: 'VisualStudioCode', path: 'C:\\Apps\\Code.exe', category: 'app' },
    ]
    expect(matchSpotlightApps(apps, 'tr 6*7')).toEqual([])
    expect(matchSpotlightApps(apps, 'notepda').map((a) => a.id)).toEqual(['app:notepad'])
    expect(matchSpotlightApps(apps, 'vsc').map((a) => a.id)).toContain('app:vsc')
    expect(matchSpotlightApps(apps, 'goo chr').map((a) => a.id)).toContain('app:chrome')

    const windows: OsWindowInfo[] = [
      {
        hwnd: '1',
        title: 'superagent - Visual Studio Code',
        processName: 'Code.exe',
        bounds: { x: 0, y: 0, w: 1200, h: 800 },
        isMinimized: false,
      },
      {
        hwnd: '2',
        title: 'Release Notes',
        processName: 'notepad.exe',
        bounds: { x: 0, y: 0, w: 800, h: 600 },
        isMinimized: false,
      },
    ]
    const winRes = createWindowsProvider('zh-CN').search(makeBaseCtx({ query: 'sup code', windows }))
    expect(winRes.map((w) => w.id)).toEqual(['win:1'])

    const cmdRes = createCommandsProvider('zh-CN').search(
      makeBaseCtx({ query: '文览', layoutMode: 'agent-deck', actions: { ...makeBaseCtx().actions, onToggleExplorer: vi.fn() } })
    )
    expect(cmdRes.some((c) => c.id === 'cmd:file-explorer')).toBe(true)
  })

  it('ranks Explorer filter results by fuzzy score while keeping empty query sort intact', () => {
    const entries: ExplorerEntry[] = [
      { name: 'z_file_explorer_notes.md', path: 'C:\\z_file_explorer_notes.md', isDir: false, isHidden: false, size: 10, mtimeMs: 1, ext: '.md' },
      { name: 'FileExplorerWindow.tsx', path: 'C:\\FileExplorerWindow.tsx', isDir: false, isHidden: false, size: 20, mtimeMs: 2, ext: '.tsx' },
      { name: 'README.md', path: 'C:\\README.md', isDir: false, isHidden: false, size: 30, mtimeMs: 3, ext: '.md' },
    ]
    const filtered = sortAndFilterExplorerEntries(entries, {
      filterQuery: 'few',
      sortBy: 'name',
      sortDir: 'asc',
      showHidden: false,
    })
    expect(filtered[0]?.name).toBe('FileExplorerWindow.tsx')
    expect(filtered.some((e) => e.name === 'README.md')).toBe(false)

    const typoFiltered = sortAndFilterExplorerEntries(entries, {
      filterQuery: 'redame',
      sortBy: 'name',
      sortDir: 'asc',
      showHidden: false,
    })
    expect(typoFiltered.map((e) => e.name)).toEqual(['README.md'])
  })

  it('matches long-gap word-boundary acronyms without false positives', () => {
    expect(fuzzyMatchScore('foos_bar_system', 'fs', { strictTightness: true })).toBeGreaterThanOrEqual(0)
    expect(
      fuzzyMatchScore('foos_bar_system_config', 'fsys', { strictTightness: true })
    ).toBeGreaterThanOrEqual(0)
    expect(fuzzyMatchScore('axbcdefghijklmnopz', 'xz', { strictTightness: true })).toBe(-1)
    expect(fuzzyMatchScore('打开终端', '打端', { strictTightness: true })).toBe(-1)
  })

  it('respects explicit mtime/size/desc sort when filtering Explorer entries', () => {
    const entries: ExplorerEntry[] = [
      { name: 'alpha.log', path: 'C:\\alpha.log', isDir: false, isHidden: false, size: 100, mtimeMs: 30, ext: '.log' },
      { name: 'zzz_beta.log', path: 'C:\\zzz_beta.log', isDir: false, isHidden: false, size: 500, mtimeMs: 10, ext: '.log' },
      { name: 'mid.log', path: 'C:\\mid.log', isDir: false, isHidden: false, size: 20, mtimeMs: 50, ext: '.log' },
    ]
    const byMtimeDesc = sortAndFilterExplorerEntries(entries, {
      filterQuery: '.log',
      sortBy: 'mtime',
      sortDir: 'desc',
      showHidden: false,
    })
    expect(byMtimeDesc.map((e) => e.name)).toEqual(['mid.log', 'alpha.log', 'zzz_beta.log'])

    const bySizeDesc = sortAndFilterExplorerEntries(entries, {
      filterQuery: '.log',
      sortBy: 'size',
      sortDir: 'desc',
      showHidden: false,
    })
    expect(bySizeDesc.map((e) => e.name)).toEqual(['zzz_beta.log', 'alpha.log', 'mid.log'])

    const byNameDesc = sortAndFilterExplorerEntries(entries, {
      filterQuery: '.log',
      sortBy: 'name',
      sortDir: 'desc',
      showHidden: false,
    })
    expect(byNameDesc.map((e) => e.name)).toEqual(['zzz_beta.log', 'mid.log', 'alpha.log'])
  })

  it('converts DIP coordinates to physical pixels across mixed-DPI displays', () => {
    const displays: DisplayMetrics[] = [
      {
        id: '1',
        displayKey: 'primary',
        isPrimary: true,
        boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: 0, w: 1920, h: 1080 },
        boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
        workAreaPx: { x: 0, y: 0, w: 3840, h: 2160 },
        scaleFactor: 2,
      },
      {
        id: '2',
        displayKey: 'secondary',
        isPrimary: false,
        boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 1920, y: 0, w: 1920, h: 1080 },
        boundsPx: { x: 3840, y: 200, w: 2880, h: 1620 },
        workAreaPx: { x: 3840, y: 200, w: 2880, h: 1620 },
        scaleFactor: 1.5,
      },
    ]
    expect(dipToPhysicalPoint(displays, 100, 200)).toEqual({ x: 200, y: 400 })
    expect(dipToPhysicalPoint(displays, 2020, 100)).toEqual({ x: 3990, y: 350 })
    expect(dipToPhysicalPoint(displays, -10, 50)).toEqual({ x: -20, y: 100 })
    expect(dipToPhysicalPoint([], 100.4, 200.6)).toEqual({ x: 100, y: 201 })
  })

  it('matches slash commands fuzzily and by typo', () => {
    expect(filterSlashCommands(CLIENT_SLASH_COMMANDS, 'stngs').map((c) => c.name)).toContain('settings')
    expect(filterSlashCommands(CLIENT_SLASH_COMMANDS, 'memroy').map((c) => c.name)).toContain('memory')
    expect(filterSlashCommands(CLIENT_SLASH_COMMANDS, 'set')[0]?.name).toBe('settings')
  })
})
