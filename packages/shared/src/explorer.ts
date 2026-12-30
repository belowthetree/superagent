import { fuzzyMatchScore } from './fuzzy-match'

export type ExplorerDriveType = 'fixed' | 'removable' | 'network' | 'cdrom' | 'ram' | 'unknown'

export interface ExplorerDriveInfo {
  id: string
  rootPath: string
  label: string
  displayName: string
  fileSystem?: string
  driveType: ExplorerDriveType
  totalBytes?: number
  freeBytes?: number
}

export interface ExplorerQuickPlace {
  id: string
  label: string
  path: string
  iconKind: 'desktop' | 'downloads' | 'documents' | 'home' | 'pictures'
}

export interface ExplorerDrivesResponse {
  quickPlaces: ExplorerQuickPlace[]
  drives: ExplorerDriveInfo[]
}

export interface ExplorerEntry {
  name: string
  path: string
  isDir: boolean
  isHidden: boolean
  isSymlink?: boolean
  size: number
  mtimeMs: number
  ext: string
}

export type ExplorerSortBy = 'name' | 'mtime' | 'size'
export type ExplorerSortDir = 'asc' | 'desc'

export interface ExplorerDirListing {
  path: string
  parentPath: string | null
  entries: ExplorerEntry[]
  totalCount: number
  truncated: boolean
  error?: string
}

export type ExplorerPreviewKind = 'text' | 'markdown' | 'image' | 'audio' | 'video' | 'binary' | 'error'

export interface ExplorerPreviewResult {
  path: string
  name: string
  kind: ExplorerPreviewKind
  size: number
  mtimeMs: number
  birthtimeMs?: number
  ext: string
  mimeType?: string
  language?: string
  content?: string
  previewUrl?: string
  dataUrl?: string
  truncated?: boolean
  iconDataUrl?: string | null
  error?: string
  note?: string
}

export type ExplorerFocusPane = 'tree' | 'current' | 'preview'
export type ExplorerDeckPhase = 'deck' | 'expanded'

export interface ExplorerConfig {
  lastDirPath: string
  showHidden: boolean
  treeWidthPx: number
}

export const DEFAULT_EXPLORER_CONFIG: ExplorerConfig = {
  lastDirPath: '',
  showHidden: false,
  treeWidthPx: 204,
}

export interface ExplorerDeckPage {
  id: string
  currentPath: string
  selectedPath: string | null
  parentSelectedPath: string | null
  selectionByDir: Record<string, string>
  history: string[]
  historyIndex: number
  filterQuery: string
  sortBy: ExplorerSortBy
  sortDir: ExplorerSortDir
  showHidden: boolean
  focusPane: ExplorerFocusPane
}

export interface ExplorerDeckState {
  phase: ExplorerDeckPhase
  pages: ExplorerDeckPage[]
  activePageIndex: number
}

export type ExplorerVisibilityEvent = {
  open: boolean
  displayId: string | null
}

export type ExplorerDeckHostAction =
  | { type: 'nav'; dir: 'l' | 'r' }
  | { type: 'expand' }
  | { type: 'restore' }

export interface ExplorerBreadcrumb {
  label: string
  path: string
}

const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:[\\/]?$/
const INVALID_WIN_ENTRY_RE = /[<>:"/\\|?*\x00-\x1f]/
const RESERVED_WIN_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

export function isWindowsStylePath(input: string): boolean {
  return /^[a-zA-Z]:/.test(input) || input.includes('\\')
}

export function toFsPathKey(rawPath: string): string {
  const norm = normalizeFsPath(rawPath)
  if (!norm) return ''
  return isWindowsStylePath(norm) ? norm.toLowerCase() : norm
}

export function normalizeFsPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) {
    return `${trimmed[0].toUpperCase()}:\\`
  }
  if (/^[a-zA-Z]:/.test(trimmed)) {
    const unified = `${trimmed[0].toUpperCase()}:${trimmed.slice(2).replace(/\//g, '\\')}`
    return unified.replace(/\\{2,}/g, '\\').replace(/\\+$/, '')
  }
  if (trimmed === '/') return '/'
  if (trimmed.startsWith('\\\\')) {
    const rest = trimmed.slice(2).replace(/\//g, '\\').replace(/\\{2,}/g, '\\').replace(/\\+$/, '')
    return `\\\\${rest}`
  }
  const unified = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  return unified || '/'
}

export function isDriveRootPath(rawPath: string): boolean {
  const norm = normalizeFsPath(rawPath)
  if (!norm) return true
  if (WINDOWS_DRIVE_ROOT_RE.test(norm)) return true
  if (norm === '/') return true
  if (norm.startsWith('\\\\')) {
    const parts = norm.slice(2).split('\\').filter(Boolean)
    return parts.length <= 2
  }
  return false
}

export function getParentDirPath(rawPath: string): string | null {
  const norm = normalizeFsPath(rawPath)
  if (!norm || isDriveRootPath(norm)) return null
  if (/^[a-zA-Z]:\\/.test(norm)) {
    const idx = norm.lastIndexOf('\\')
    if (idx <= 2) return `${norm.slice(0, 2)}\\`
    return norm.slice(0, idx)
  }
  if (norm.startsWith('\\\\')) {
    const idx = norm.lastIndexOf('\\')
    const parts = norm.slice(2).split('\\').filter(Boolean)
    if (parts.length <= 2) return null
    return norm.slice(0, idx)
  }
  const idx = norm.lastIndexOf('/')
  if (idx <= 0) return '/'
  return norm.slice(0, idx)
}

export function getPathBaseName(rawPath: string): string {
  const norm = normalizeFsPath(rawPath)
  if (!norm) return ''
  if (isDriveRootPath(norm)) return norm
  const sep = norm.includes('\\') ? '\\' : '/'
  const idx = norm.lastIndexOf(sep)
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

export function getPathBreadcrumbs(rawPath: string): ExplorerBreadcrumb[] {
  const norm = normalizeFsPath(rawPath)
  if (!norm) return []
  if (/^[a-zA-Z]:\\/.test(norm)) {
    const root = `${norm.slice(0, 2)}\\`
    const rest = norm.slice(3).split('\\').filter(Boolean)
    const out: ExplorerBreadcrumb[] = [{ label: norm.slice(0, 2), path: root }]
    let cur = root
    for (const seg of rest) {
      cur = cur.endsWith('\\') ? `${cur}${seg}` : `${cur}\\${seg}`
      out.push({ label: seg, path: cur })
    }
    return out
  }
  if (norm.startsWith('\\\\')) {
    const parts = norm.slice(2).split('\\').filter(Boolean)
    if (parts.length === 0) return []
    if (parts.length === 1) {
      const server = `\\\\${parts[0]}`
      return [{ label: server, path: server }]
    }
    const root = `\\\\${parts[0]}\\${parts[1]}`
    const out: ExplorerBreadcrumb[] = [{ label: root, path: root }]
    let cur = root
    for (const seg of parts.slice(2)) {
      cur = `${cur}\\${seg}`
      out.push({ label: seg, path: cur })
    }
    return out
  }
  if (norm === '/') return [{ label: '/', path: '/' }]
  const parts = norm.split('/').filter(Boolean)
  const out: ExplorerBreadcrumb[] = [{ label: '/', path: '/' }]
  let cur = ''
  for (const seg of parts) {
    cur = `${cur}/${seg}`
    out.push({ label: seg, path: cur })
  }
  return out
}

export function isValidEntryName(name: string): boolean {
  if (typeof name !== 'string') return false
  const trimmed = name.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return false
  if (trimmed !== name) return false
  if (trimmed.endsWith('.') || trimmed.endsWith(' ')) return false
  if (INVALID_WIN_ENTRY_RE.test(trimmed)) return false
  const baseUpper = trimmed.split('.')[0].toUpperCase()
  if (RESERVED_WIN_NAMES.has(baseUpper)) return false
  return true
}

export function normalizeExplorerConfig(partial?: Partial<ExplorerConfig>): ExplorerConfig {
  const src = partial ?? {}
  const width =
    typeof src.treeWidthPx === 'number' && Number.isFinite(src.treeWidthPx)
      ? Math.round(Math.max(156, Math.min(340, src.treeWidthPx)))
      : DEFAULT_EXPLORER_CONFIG.treeWidthPx
  return {
    lastDirPath: typeof src.lastDirPath === 'string' ? normalizeFsPath(src.lastDirPath) : '',
    showHidden: typeof src.showHidden === 'boolean' ? src.showHidden : DEFAULT_EXPLORER_CONFIG.showHidden,
    treeWidthPx: width,
  }
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let val = bytes / 1024
  let i = 0
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024
    i++
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`
}

let pageSeq = 0

function nextPageId(): string {
  pageSeq += 1
  return `exp-page-${pageSeq}`
}

export function createExplorerDeckPage(
  initialPath = 'C:\\',
  opts?: { selectedPath?: string | null; showHidden?: boolean; id?: string }
): ExplorerDeckPage {
  const norm = normalizeFsPath(initialPath) || 'C:\\'
  const normKey = toFsPathKey(norm)
  const selected = opts?.selectedPath ? normalizeFsPath(opts.selectedPath) : null
  return {
    id: opts?.id ?? nextPageId(),
    currentPath: norm,
    selectedPath: selected,
    parentSelectedPath: norm,
    selectionByDir: selected ? { [normKey]: selected } : {},
    history: [norm],
    historyIndex: 0,
    filterQuery: '',
    sortBy: 'name',
    sortDir: 'asc',
    showHidden: Boolean(opts?.showHidden),
    focusPane: 'current',
  }
}

export function createInitialExplorerDeck(
  initialPath = 'C:\\',
  opts?: { selectedPath?: string | null; showHidden?: boolean }
): ExplorerDeckState {
  return {
    phase: 'deck',
    pages: [createExplorerDeckPage(initialPath, opts)],
    activePageIndex: 0,
  }
}

export type ExplorerDeckAction =
  | { type: 'add-page'; initialPath?: string; selectedPath?: string | null }
  | { type: 'close-page'; pageIndex?: number }
  | { type: 'deck-nav'; dir: 'l' | 'r' }
  | { type: 'deck-jump'; pageIndex: number }
  | { type: 'deck-expand' }
  | { type: 'deck-restore' }
  | { type: 'open-path'; dirPath: string; selectedPath?: string | null }
  | { type: 'navigate-dir'; dirPath: string; selectedPath?: string | null; pushHistory?: boolean; focusPane?: ExplorerFocusPane }
  | { type: 'go-parent' }
  | { type: 'history-nav'; dir: 'back' | 'forward' }
  | { type: 'select-entry'; path: string | null }
  | { type: 'set-focus-pane'; pane: ExplorerFocusPane }
  | { type: 'set-filter'; query: string }
  | { type: 'set-sort'; sortBy: ExplorerSortBy; sortDir?: ExplorerSortDir }
  | { type: 'toggle-hidden' }

export interface ExplorerDeckReduceResult {
  state: ExplorerDeckState
  shouldCloseWindow: boolean
}

function updateActivePage(
  state: ExplorerDeckState,
  updater: (page: ExplorerDeckPage) => ExplorerDeckPage
): ExplorerDeckState {
  if (state.pages.length === 0) return state
  const idx = Math.max(0, Math.min(state.activePageIndex, state.pages.length - 1))
  const prev = state.pages[idx]
  const next = updater(prev)
  if (next === prev) return state
  const pages = [...state.pages]
  pages[idx] = next
  return { ...state, pages, activePageIndex: idx }
}

function pushHistoryPath(
  page: ExplorerDeckPage,
  nextPath: string
): { history: string[]; historyIndex: number } {
  const truncated = page.history.slice(0, page.historyIndex + 1)
  if (truncated[truncated.length - 1] === nextPath) {
    return { history: truncated, historyIndex: truncated.length - 1 }
  }
  const next = [...truncated, nextPath]
  const MAX_HIST = 80
  if (next.length > MAX_HIST) {
    next.shift()
  }
  return { history: next, historyIndex: next.length - 1 }
}

export function reduceExplorerDeck(
  state: ExplorerDeckState,
  action: ExplorerDeckAction
): ExplorerDeckReduceResult {
  const count = state.pages.length
  const activeIdx = count > 0 ? Math.max(0, Math.min(state.activePageIndex, count - 1)) : 0
  const activePage = state.pages[activeIdx]

  if (action.type === 'add-page') {
    const basePath = action.initialPath
      ? normalizeFsPath(action.initialPath)
      : activePage?.currentPath || 'C:\\'
    const newPage = createExplorerDeckPage(basePath, {
      selectedPath: action.selectedPath,
      showHidden: activePage?.showHidden,
    })
    const insertAt = Math.min(count, activeIdx + 1)
    const pages = [...state.pages]
    pages.splice(insertAt, 0, newPage)
    return {
      state: { phase: 'deck', pages, activePageIndex: insertAt },
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'close-page') {
    const targetIdx =
      typeof action.pageIndex === 'number'
        ? Math.max(0, Math.min(action.pageIndex, count - 1))
        : activeIdx
    if (count <= 1) {
      return { state, shouldCloseWindow: true }
    }
    const pages = state.pages.filter((_, i) => i !== targetIdx)
    const nextIdx =
      targetIdx < activeIdx
        ? activeIdx - 1
        : Math.min(activeIdx, pages.length - 1)
    return {
      state: { ...state, pages, activePageIndex: Math.max(0, nextIdx) },
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'deck-nav') {
    if (count === 0) return { state, shouldCloseWindow: false }
    const delta = action.dir === 'r' ? 1 : -1
    const nextIdx = Math.max(0, Math.min(count - 1, activeIdx + delta))
    if (state.phase === 'expanded') {
      return {
        state: { ...state, phase: 'deck', activePageIndex: nextIdx },
        shouldCloseWindow: false,
      }
    }
    if (nextIdx === activeIdx) return { state, shouldCloseWindow: false }
    return {
      state: { ...state, activePageIndex: nextIdx },
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'deck-jump') {
    if (count === 0) return { state, shouldCloseWindow: false }
    const nextIdx = Math.max(0, Math.min(count - 1, action.pageIndex))
    return {
      state: { ...state, phase: 'deck', activePageIndex: nextIdx },
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'deck-expand') {
    return {
      state: { ...state, phase: state.phase === 'expanded' ? 'deck' : 'expanded' },
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'deck-restore') {
    if (state.phase === 'deck') return { state, shouldCloseWindow: false }
    return { state: { ...state, phase: 'deck' }, shouldCloseWindow: false }
  }

  if (action.type === 'open-path' || action.type === 'navigate-dir') {
    const raw = action.dirPath
    const nextDir = normalizeFsPath(raw)
    if (!nextDir) return { state, shouldCloseWindow: false }
    return {
      state: updateActivePage(state, (page) => {
        const nextSelectionByDir = { ...page.selectionByDir }
        const curKey = toFsPathKey(page.currentPath)
        const nextKey = toFsPathKey(nextDir)
        if (page.selectedPath) {
          nextSelectionByDir[curKey] = page.selectedPath
        }
        const restoredSelection =
          action.selectedPath !== undefined
            ? action.selectedPath
              ? normalizeFsPath(action.selectedPath)
              : null
            : (nextSelectionByDir[nextKey] ?? null)
        if (restoredSelection) {
          nextSelectionByDir[nextKey] = restoredSelection
        }
        const pushHist = action.type === 'open-path' ? true : action.pushHistory !== false
        const hist = pushHist
          ? pushHistoryPath(page, nextDir)
          : { history: page.history, historyIndex: page.historyIndex }
        return {
          ...page,
          currentPath: nextDir,
          selectedPath: restoredSelection,
          parentSelectedPath: nextDir,
          selectionByDir: nextSelectionByDir,
          filterQuery: '',
          history: hist.history,
          historyIndex: hist.historyIndex,
          focusPane: action.type === 'navigate-dir' && action.focusPane ? action.focusPane : page.focusPane,
        }
      }),
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'go-parent') {
    return {
      state: updateActivePage(state, (page) => {
        const parent = getParentDirPath(page.currentPath)
        if (!parent) {
          return page.focusPane === 'tree' ? page : { ...page, focusPane: 'tree' }
        }
        const nextSelectionByDir = { ...page.selectionByDir }
        const curKey = toFsPathKey(page.currentPath)
        const parentKey = toFsPathKey(parent)
        if (page.selectedPath) {
          nextSelectionByDir[curKey] = page.selectedPath
        }
        nextSelectionByDir[parentKey] = page.currentPath
        const hist = pushHistoryPath(page, parent)
        return {
          ...page,
          currentPath: parent,
          selectedPath: page.currentPath,
          parentSelectedPath: parent,
          selectionByDir: nextSelectionByDir,
          filterQuery: '',
          history: hist.history,
          historyIndex: hist.historyIndex,
          focusPane: 'current',
        }
      }),
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'history-nav') {
    return {
      state: updateActivePage(state, (page) => {
        const nextHistIdx =
          action.dir === 'back' ? page.historyIndex - 1 : page.historyIndex + 1
        if (nextHistIdx < 0 || nextHistIdx >= page.history.length) return page
        const target = page.history[nextHistIdx]
        const nextSelectionByDir = { ...page.selectionByDir }
        const curKey = toFsPathKey(page.currentPath)
        const targetKey = toFsPathKey(target)
        if (page.selectedPath) nextSelectionByDir[curKey] = page.selectedPath
        return {
          ...page,
          currentPath: target,
          selectedPath: nextSelectionByDir[targetKey] ?? null,
          parentSelectedPath: target,
          selectionByDir: nextSelectionByDir,
          filterQuery: '',
          historyIndex: nextHistIdx,
          focusPane: 'current',
        }
      }),
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'select-entry') {
    return {
      state: updateActivePage(state, (page) => {
        const normSel = action.path ? normalizeFsPath(action.path) : null
        if (normSel === page.selectedPath) return page
        const nextSelectionByDir = { ...page.selectionByDir }
        const curKey = toFsPathKey(page.currentPath)
        if (normSel) nextSelectionByDir[curKey] = normSel
        else delete nextSelectionByDir[curKey]
        return {
          ...page,
          selectedPath: normSel,
          selectionByDir: nextSelectionByDir,
        }
      }),
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'set-focus-pane') {
    return {
      state: updateActivePage(state, (page) =>
        page.focusPane === action.pane ? page : { ...page, focusPane: action.pane }
      ),
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'set-filter') {
    return {
      state: updateActivePage(state, (page) =>
        page.filterQuery === action.query ? page : { ...page, filterQuery: action.query }
      ),
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'set-sort') {
    return {
      state: updateActivePage(state, (page) => {
        const nextDir: ExplorerSortDir =
          action.sortDir ??
          (page.sortBy === action.sortBy ? (page.sortDir === 'asc' ? 'desc' : 'asc') : 'asc')
        return { ...page, sortBy: action.sortBy, sortDir: nextDir }
      }),
      shouldCloseWindow: false,
    }
  }

  if (action.type === 'toggle-hidden') {
    return {
      state: updateActivePage(state, (page) => ({ ...page, showHidden: !page.showHidden })),
      shouldCloseWindow: false,
    }
  }

  return { state, shouldCloseWindow: false }
}

const explorerCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function sortAndFilterExplorerEntries(
  entries: readonly ExplorerEntry[],
  opts: {
    filterQuery: string
    sortBy: ExplorerSortBy
    sortDir: ExplorerSortDir
    showHidden: boolean
  }
): ExplorerEntry[] {
  const q = opts.filterQuery.trim()
  const sign = opts.sortDir === 'asc' ? 1 : -1
  const compareBase = (a: ExplorerEntry, b: ExplorerEntry): number => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    if (opts.sortBy === 'size') {
      return (a.size - b.size) * sign || explorerCollator.compare(a.name, b.name)
    }
    if (opts.sortBy === 'mtime') {
      return (a.mtimeMs - b.mtimeMs) * sign || explorerCollator.compare(a.name, b.name)
    }
    return explorerCollator.compare(a.name, b.name) * sign
  }
  if (!q) {
    const out = entries.filter((e) => opts.showHidden || !e.isHidden)
    out.sort(compareBase)
    return out
  }
  const scored: Array<{ entry: ExplorerEntry; score: number }> = []
  for (const e of entries) {
    if (!opts.showHidden && e.isHidden) continue
    const score = fuzzyMatchScore(e.name, q)
    if (score >= 0) scored.push({ entry: e, score })
  }
  const useRelevanceFirst = opts.sortBy === 'name' && opts.sortDir === 'asc'
  if (useRelevanceFirst) {
    scored.sort((a, b) => a.score - b.score || compareBase(a.entry, b.entry))
  } else {
    scored.sort((a, b) => compareBase(a.entry, b.entry) || a.score - b.score)
  }
  return scored.map((item) => item.entry)
}

export function resolveVisibleSelectedEntry(
  visibleEntries: readonly ExplorerEntry[],
  selectedPath: string | null
): ExplorerEntry | null {
  if (!selectedPath) return null
  const key = toFsPathKey(selectedPath)
  if (!key) return null
  return visibleEntries.find((e) => toFsPathKey(e.path) === key) ?? null
}

export function computeVirtualWindow(
  totalCount: number,
  rowHeight: number,
  viewportHeight: number,
  scrollTop: number,
  overscan = 8
): {
  totalHeight: number
  effectiveScrollTop: number
  startIdx: number
  endIdx: number
} {
  const safeCount = Math.max(0, totalCount)
  const safeRowH = Math.max(1, rowHeight)
  const safeViewportH = Math.max(0, viewportHeight)
  const totalHeight = safeCount * safeRowH
  const maxScrollTop = Math.max(0, totalHeight - safeViewportH)
  const rawScrollTop = Number.isFinite(scrollTop) ? scrollTop : 0
  const effectiveScrollTop = Math.max(0, Math.min(rawScrollTop, maxScrollTop))
  const safeOverscan = Math.max(0, overscan)
  const startIdx = Math.max(0, Math.floor(effectiveScrollTop / safeRowH) - safeOverscan)
  const endIdx = Math.min(
    safeCount,
    Math.ceil((effectiveScrollTop + safeViewportH) / safeRowH) + safeOverscan
  )
  return { totalHeight, effectiveScrollTop, startIdx, endIdx }
}
