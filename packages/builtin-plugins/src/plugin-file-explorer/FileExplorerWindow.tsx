import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FolderPlus,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import {
  DEFAULT_EXPLORER_CONFIG,
  createInitialExplorerDeck,
  getParentDirPath,
  getPathBaseName,
  getPathBreadcrumbs,
  normalizeFsPath,
  reduceExplorerDeck,
  resolveVisibleSelectedEntry,
  sortAndFilterExplorerEntries,
  toFsPathKey,
  type ExplorerConfig,
  type ExplorerDeckHostAction,
  type ExplorerDeckState,
  type ExplorerDirListing,
  type ExplorerDriveInfo,
  type ExplorerEntry,
  type ExplorerPreviewResult,
  type ExplorerQuickPlace,
  type ExplorerSortBy,
} from '@superagent/shared'
import { DriveTreePane } from './DriveTreePane'
import { MillerColumn } from './MillerColumn'
import { FilePreviewPane } from './FilePreviewPane'
import { useI18n } from '../i18n'
import './explorer.css'

export interface FileExplorerRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

export interface FileExplorerWindowProps {
  rpc: FileExplorerRpcLike
}

export const FileExplorerWindow: React.FC<FileExplorerWindowProps> = ({ rpc }) => {
  const { l } = useI18n()
  const [initialized, setInitialized] = useState(false)
  const [exiting, setExiting] = useState(false)
  const [quickPlaces, setQuickPlaces] = useState<ExplorerQuickPlace[]>([])
  const [drives, setDrives] = useState<ExplorerDriveInfo[]>([])
  const [treeWidth, setTreeWidth] = useState(DEFAULT_EXPLORER_CONFIG.treeWidthPx)
  const [deck, setDeck] = useState<ExplorerDeckState>(() => createInitialExplorerDeck('C:\\'))
  const [currentListing, setCurrentListing] = useState<ExplorerDirListing | null>(null)
  const [parentListing, setParentListing] = useState<ExplorerDirListing | null>(null)
  const [childListing, setChildListing] = useState<ExplorerDirListing | null>(null)
  const [preview, setPreview] = useState<ExplorerPreviewResult | null>(null)
  const [currentLoading, setCurrentLoading] = useState(false)
  const [childLoading, setChildLoading] = useState(false)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewZoomed, setPreviewZoomed] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [promptMode, setPromptMode] = useState<
    | { kind: 'mkdir'; value: string }
    | { kind: 'rename'; target: ExplorerEntry; value: string }
    | { kind: 'trash'; target: ExplorerEntry }
    | null
  >(null)
  const [toast, setToast] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  const curSeqRef = useRef(0)
  const parentSeqRef = useRef(0)
  const rightSeqRef = useRef(0)
  const lastCurReloadTickRef = useRef(0)
  const lastRightReloadTickRef = useRef(0)
  const initializedRef = useRef(false)
  const queuedOpenPathRef = useRef<string | null>(null)
  const filterInputRef = useRef<HTMLInputElement>(null)
  const pathInputRef = useRef<HTMLInputElement>(null)
  const promptInputRef = useRef<HTMLInputElement>(null)
  const trashConfirmBtnRef = useRef<HTMLButtonElement>(null)
  const toastTimerRef = useRef<number | null>(null)
  const deckRef = useRef(deck)
  deckRef.current = deck
  const currentListingRef = useRef<ExplorerDirListing | null>(null)
  currentListingRef.current = currentListing
  const parentListingRef = useRef<ExplorerDirListing | null>(null)
  parentListingRef.current = parentListing
  const childListingRef = useRef<ExplorerDirListing | null>(null)
  childListingRef.current = childListing
  const lastShowHiddenRef = useRef<boolean | null>(null)
  const lastRememberedDirRef = useRef<string>('')

  const activePage = deck.pages[deck.activePageIndex] ?? deck.pages[0]

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current)
    }
  }, [])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2000)
  }, [])

  const closeExplorer = useCallback(() => {
    void rpc.invoke('explorer.close').catch(() => undefined)
  }, [rpc])

  const dispatch = useCallback(
    (action: Parameters<typeof reduceExplorerDeck>[1]) => {
      const res = reduceExplorerDeck(deckRef.current, action)
      if (res.shouldCloseWindow) {
        closeExplorer()
        return
      }
      deckRef.current = res.state
      setDeck(res.state)
    },
    [closeExplorer]
  )

  const listDirRpc = useCallback(
    (dirPath: string, opts?: { bypassCache?: boolean; showHidden?: boolean }) =>
      rpc.invoke<ExplorerDirListing>('explorer.listDir', dirPath, opts),
    [rpc]
  )

  const resolveOpenTarget = useCallback(
    async (rawPath: string): Promise<{ dirPath: string; selectedPath: string | null }> => {
      const norm = normalizeFsPath(rawPath)
      const parent = getParentDirPath(norm)
      try {
        const res = await listDirRpc(norm)
        if (!res.error) return { dirPath: norm, selectedPath: null }
      } catch {
        // 视作文件路径回退到父目录
      }
      if (parent) return { dirPath: parent, selectedPath: norm }
      return { dirPath: norm, selectedPath: null }
    },
    [listDirRpc]
  )

  // 初始化磁盘、快捷位置与上次停留目录（并原子消费 pendingOpenPath）
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [stateRes, drivesRes] = await Promise.all([
        rpc
          .invoke<{
            open: boolean
            config: ExplorerConfig
            pendingOpenPath?: string | null
          }>('explorer.getState', { consumePending: true })
          .catch(() => null),
        rpc
          .invoke<{ quickPlaces: ExplorerQuickPlace[]; drives: ExplorerDriveInfo[] }>(
            'explorer.listDrives'
          )
          .catch(() => null),
      ])
      if (cancelled) return
      if (drivesRes) {
        setQuickPlaces(drivesRes.quickPlaces)
        setDrives(drivesRes.drives)
      }
      const cfg = stateRes?.config ?? DEFAULT_EXPLORER_CONFIG
      lastRememberedDirRef.current = cfg.lastDirPath || ''
      setTreeWidth(cfg.treeWidthPx || DEFAULT_EXPLORER_CONFIG.treeWidthPx)
      const queuedPath = queuedOpenPathRef.current ?? stateRes?.pendingOpenPath ?? null
      queuedOpenPathRef.current = null
      let initDir =
        cfg.lastDirPath ||
        drivesRes?.quickPlaces?.[0]?.path ||
        drivesRes?.drives?.[0]?.rootPath ||
        'C:\\'
      let initSelected: string | null = null
      if (queuedPath) {
        const resolved = await resolveOpenTarget(queuedPath)
        if (cancelled) return
        initDir = resolved.dirPath || initDir
        initSelected = resolved.selectedPath
      }
      const initDeck = createInitialExplorerDeck(initDir, {
        selectedPath: initSelected,
        showHidden: cfg.showHidden,
      })
      deckRef.current = initDeck
      setDeck(initDeck)
      initializedRef.current = true
      setInitialized(true)
    })()

    return () => {
      cancelled = true
    }
  }, [rpc, resolveOpenTarget])

  // 订阅宿主转发的独立牌堆事件（Win+方向键、定位路径、关闭动画）
  useEffect(() => {
    const unsubs = [
      rpc.on<ExplorerDeckHostAction>('explorer:deck-action', (action) => {
        if (!action) return
        if (action.type === 'nav') dispatch({ type: 'deck-nav', dir: action.dir })
        else if (action.type === 'expand') dispatch({ type: 'deck-expand' })
        else if (action.type === 'restore') dispatch({ type: 'deck-restore' })
      }),
      rpc.on<{ path?: string }>('explorer:open-path', (ev) => {
        if (!ev?.path) return
        if (!initializedRef.current) {
          queuedOpenPathRef.current = ev.path
          return
        }
        void resolveOpenTarget(ev.path).then((resolved) => {
          dispatch({
            type: 'open-path',
            dirPath: resolved.dirPath,
            selectedPath: resolved.selectedPath ?? undefined,
          })
        })
      }),
      rpc.on('explorer:closing', () => {
        setExiting(true)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, dispatch, resolveOpenTarget])

  // 轻量记忆当前所在目录（写入插件独立 KV 存储，不污染 desk.patch.yml 全局配置广播）
  useEffect(() => {
    if (!initialized || !activePage?.currentPath) return
    const targetPath = activePage.currentPath
    if (toFsPathKey(targetPath) === toFsPathKey(lastRememberedDirRef.current)) return
    const timer = window.setTimeout(() => {
      lastRememberedDirRef.current = targetPath
      void rpc.invoke('explorer.rememberDir', targetPath).catch(() => undefined)
    }, 350)
    return () => window.clearTimeout(timer)
  }, [rpc, initialized, activePage?.currentPath])

  // 加载当前目录与上级目录（优先复用右栏子目录或左栏父目录已加载快照，仅 reloadTick 变更时绕过缓存）
  useEffect(() => {
    if (!initialized || !activePage?.currentPath) return
    const curSeq = ++curSeqRef.current
    const parentSeq = ++parentSeqRef.current
    const dir = activePage.currentPath
    const parentDir = getParentDirPath(dir)
    const bypass = reloadTick !== lastCurReloadTickRef.current
    lastCurReloadTickRef.current = reloadTick
    const showHiddenChanged =
      lastShowHiddenRef.current !== null && lastShowHiddenRef.current !== activePage.showHidden
    lastShowHiddenRef.current = activePage.showHidden
    const prevCurrent = currentListingRef.current
    const prevParent = parentListingRef.current
    const prevChild = childListingRef.current

    const applyResolvedCurrent = (res: ExplorerDirListing) => {
      setCurrentListing(res)
      setCurrentLoading(false)
      const curPage = deckRef.current.pages[deckRef.current.activePageIndex]
      const sorted = curPage
        ? sortAndFilterExplorerEntries(res.entries, {
            filterQuery: curPage.filterQuery,
            sortBy: curPage.sortBy,
            sortDir: curPage.sortDir,
            showHidden: curPage.showHidden,
          })
        : res.entries
      const exists = Boolean(resolveVisibleSelectedEntry(sorted, curPage?.selectedPath ?? null))
      if (!exists) {
        dispatch({ type: 'select-entry', path: sorted[0]?.path ?? null })
      }
    }

    const dirKey = toFsPathKey(dir)
    const reusableCurrent =
      !bypass && !showHiddenChanged
        ? prevChild && !prevChild.error && toFsPathKey(prevChild.path) === dirKey
          ? prevChild
          : prevParent && !prevParent.error && toFsPathKey(prevParent.path) === dirKey
            ? prevParent
            : null
        : null

    if (reusableCurrent) {
      applyResolvedCurrent(reusableCurrent)
    } else {
      setCurrentLoading(true)
      void listDirRpc(dir, { bypassCache: bypass, showHidden: activePage.showHidden })
        .then((res) => {
          if (curSeq !== curSeqRef.current) return
          applyResolvedCurrent(res)
        })
        .catch(() => {
          if (curSeq === curSeqRef.current) setCurrentLoading(false)
        })
    }

    if (!parentDir) {
      setParentListing(null)
    } else {
      const parentKey = toFsPathKey(parentDir)
      const reusableParent =
        !bypass && !showHiddenChanged
          ? prevCurrent && !prevCurrent.error && toFsPathKey(prevCurrent.path) === parentKey
            ? prevCurrent
            : prevParent && !prevParent.error && toFsPathKey(prevParent.path) === parentKey
              ? prevParent
              : null
          : null

      if (reusableParent) {
        setParentListing(reusableParent)
      } else {
        if (prevCurrent && toFsPathKey(prevCurrent.path) === parentKey) {
          setParentListing(prevCurrent)
        }
        void listDirRpc(parentDir, { bypassCache: bypass, showHidden: activePage.showHidden })
          .then((res) => {
            if (parentSeq !== parentSeqRef.current) return
            setParentListing(res)
          })
          .catch(() => {
            if (parentSeq === parentSeqRef.current) setParentListing(null)
          })
      }
    }
  }, [initialized, activePage?.currentPath, activePage?.showHidden, reloadTick, listDirRpc, dispatch])

  const visibleEntries = useMemo(() => {
    if (!activePage || !currentListing) return []
    return sortAndFilterExplorerEntries(currentListing.entries, {
      filterQuery: activePage.filterQuery,
      sortBy: activePage.sortBy,
      sortDir: activePage.sortDir,
      showHidden: activePage.showHidden,
    })
  }, [currentListing, activePage?.filterQuery, activePage?.sortBy, activePage?.sortDir, activePage?.showHidden])

  const visibleParentEntries = useMemo(() => {
    if (!activePage || !parentListing) return []
    return sortAndFilterExplorerEntries(parentListing.entries, {
      filterQuery: '',
      sortBy: activePage.sortBy,
      sortDir: activePage.sortDir,
      showHidden: activePage.showHidden,
    })
  }, [parentListing, activePage?.sortBy, activePage?.sortDir, activePage?.showHidden])

  const selectedEntry = useMemo(
    () => resolveVisibleSelectedEntry(visibleEntries, activePage?.selectedPath ?? null),
    [visibleEntries, activePage?.selectedPath]
  )

  // 过滤后若当前选中项被隐藏，自动切到首个可见项（无匹配项时 selectedEntry 严格为 null）
  useEffect(() => {
    if (!initialized || !activePage || !currentListing) return
    if (!activePage.filterQuery.trim()) return
    const visibleSelected = resolveVisibleSelectedEntry(visibleEntries, activePage.selectedPath)
    if (!visibleSelected && visibleEntries.length > 0) {
      dispatch({ type: 'select-entry', path: visibleEntries[0].path })
    }
  }, [initialized, activePage?.filterQuery, activePage?.selectedPath, currentListing, visibleEntries, dispatch])

  // 右栏防抖（60ms）异步加载子目录列表或文件预览，递增序号丢弃过期结果
  useEffect(() => {
    setPreviewZoomed(false)
    if (!initialized || !selectedEntry) {
      setChildListing(null)
      setPreview(null)
      setChildLoading(false)
      setPreviewLoading(false)
      return
    }
    const seq = ++rightSeqRef.current
    const bypass = reloadTick !== lastRightReloadTickRef.current
    lastRightReloadTickRef.current = reloadTick
    const timer = window.setTimeout(() => {
      if (selectedEntry.isDir) {
        setPreview(null)
        setChildLoading(true)
        void listDirRpc(selectedEntry.path, {
          bypassCache: bypass,
          showHidden: activePage?.showHidden,
        })
          .then((res) => {
            if (seq !== rightSeqRef.current) return
            setChildListing(res)
            setChildLoading(false)
          })
          .catch(() => {
            if (seq === rightSeqRef.current) setChildLoading(false)
          })
      } else {
        setChildListing(null)
        setPreviewLoading(true)
        void rpc
          .invoke<ExplorerPreviewResult>('explorer.previewFile', selectedEntry.path)
          .then((res) => {
            if (seq !== rightSeqRef.current) return
            setPreview(res)
            setPreviewLoading(false)
          })
          .catch(() => {
            if (seq === rightSeqRef.current) setPreviewLoading(false)
          })
      }
    }, 60)
    return () => window.clearTimeout(timer)
  }, [initialized, selectedEntry?.path, selectedEntry?.isDir, activePage?.showHidden, reloadTick, listDirRpc, rpc])

  const currentDrive = useMemo(() => {
    if (!activePage?.currentPath) return null
    const normKey = toFsPathKey(activePage.currentPath)
    return drives.find((d) => normKey.startsWith(toFsPathKey(d.rootPath))) ?? null
  }, [drives, activePage?.currentPath])

  const handleOpenFile = useCallback(
    (filePath: string) => {
      void rpc.invoke('explorer.openFile', filePath).catch(() => undefined)
    },
    [rpc]
  )

  const handleReveal = useCallback(
    (targetPath: string) => {
      void rpc.invoke('explorer.revealInSystem', targetPath).catch(() => undefined)
    },
    [rpc]
  )

  const handleCopyPath = useCallback(
    (targetPath: string) => {
      void rpc.invoke('os.writeClipboard', targetPath).catch(() => undefined)
      showToast(l('已复制路径', 'Path copied'))
    },
    [rpc, showToast, l]
  )

  const handleSendToAgent = useCallback(
    (targetPath: string) => {
      void rpc
        .invoke('shell.toggleOverlay', 'agent', {
          initialPrompt: l('请帮我查看并处理路径：{path}', 'Please inspect and handle this path: {path}', {
            path: targetPath,
          }),
          autoSend: false,
        })
        .catch(() => undefined)
    },
    [rpc, l]
  )

  const submitPrompt = useCallback(async () => {
    if (!promptMode || !activePage) return
    if (promptMode.kind === 'mkdir') {
      const name = promptMode.value.trim()
      if (!name) return
      const res = await rpc.invoke<{ ok: boolean; path?: string; error?: string }>(
        'explorer.mkdir',
        activePage.currentPath,
        name
      )
      if (res.ok && res.path) {
        setPromptMode(null)
        setReloadTick((v) => v + 1)
        dispatch({ type: 'select-entry', path: res.path })
        showToast(l('已创建文件夹', 'Folder created'))
      } else {
        showToast(res.error ?? l('创建失败', 'Create failed'))
      }
      return
    }
    if (promptMode.kind === 'rename') {
      const nextName = promptMode.value.trim()
      if (!nextName) return
      const res = await rpc.invoke<{ ok: boolean; path?: string; error?: string }>(
        'explorer.rename',
        promptMode.target.path,
        nextName
      )
      if (res.ok && res.path) {
        setPromptMode(null)
        setReloadTick((v) => v + 1)
        dispatch({ type: 'select-entry', path: res.path })
        showToast(l('已重命名', 'Renamed'))
      } else {
        showToast(res.error ?? l('重命名失败', 'Rename failed'))
      }
      return
    }
    if (promptMode.kind === 'trash') {
      const res = await rpc.invoke<{ ok: boolean; error?: string }>(
        'explorer.trash',
        promptMode.target.path
      )
      if (res.ok) {
        setPromptMode(null)
        setReloadTick((v) => v + 1)
        showToast(l('已移至回收站', 'Moved to Recycle Bin'))
      } else {
        showToast(res.error ?? l('删除失败', 'Delete failed'))
      }
    }
  }, [promptMode, activePage, rpc, dispatch, showToast, l])

  useEffect(() => {
    if (filterOpen) filterInputRef.current?.focus()
  }, [filterOpen])

  useEffect(() => {
    if (editingPath) {
      setPathDraft(activePage?.currentPath ?? '')
      requestAnimationFrame(() => {
        pathInputRef.current?.focus()
        pathInputRef.current?.select()
      })
    }
  }, [editingPath, activePage?.currentPath])

  useEffect(() => {
    if (!promptMode) return
    requestAnimationFrame(() => {
      if (promptMode.kind === 'trash') {
        trashConfirmBtnRef.current?.focus()
      } else {
        promptInputRef.current?.focus()
        promptInputRef.current?.select()
      }
    })
  }, [promptMode])

  // 主键盘事件中枢
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!activePage) return
      const target = e.target as HTMLElement | null
      const inInput = Boolean(
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
      )

      if (e.key === 'Escape') {
        if (promptMode) {
          e.preventDefault()
          setPromptMode(null)
          return
        }
        if (editingPath) {
          e.preventDefault()
          setEditingPath(false)
          return
        }
        if (filterOpen || activePage.filterQuery) {
          e.preventDefault()
          setFilterOpen(false)
          dispatch({ type: 'set-filter', query: '' })
          return
        }
        if (previewZoomed) {
          e.preventDefault()
          setPreviewZoomed(false)
          return
        }
        return
      }

      if (promptMode) {
        if (
          promptMode.kind === 'trash' &&
          e.key === 'Enter' &&
          !(target?.tagName === 'BUTTON' && target !== trashConfirmBtnRef.current)
        ) {
          e.preventDefault()
          void submitPrompt()
        }
        return
      }

      if (inInput) return

      if (e.ctrlKey && e.key.toLowerCase() === 't') {
        e.preventDefault()
        dispatch({ type: 'add-page', initialPath: activePage.currentPath })
        return
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'w') {
        e.preventDefault()
        dispatch({ type: 'close-page' })
        return
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'l') {
        e.preventDefault()
        setEditingPath(true)
        return
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setFilterOpen(true)
        return
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        setPromptMode({ kind: 'mkdir', value: l('新建文件夹', 'New Folder') })
        return
      }
      if (e.ctrlKey && e.key === 'Enter') {
        e.preventDefault()
        handleSendToAgent(selectedEntry?.path ?? activePage.currentPath)
        return
      }
      if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault()
        dispatch({ type: 'history-nav', dir: 'back' })
        return
      }
      if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault()
        dispatch({ type: 'history-nav', dir: 'forward' })
        return
      }

      if (e.key === '/') {
        e.preventDefault()
        setFilterOpen(true)
        return
      }
      if (e.key === 'F5') {
        e.preventDefault()
        setReloadTick((v) => v + 1)
        return
      }
      if (e.key === 'Tab') {
        e.preventDefault()
        const order: Array<'tree' | 'current' | 'preview'> = ['tree', 'current', 'preview']
        const idx = order.indexOf(activePage.focusPane)
        const nextIdx = (idx + (e.shiftKey ? -1 : 1) + order.length) % order.length
        dispatch({ type: 'set-focus-pane', pane: order[nextIdx] })
        return
      }
      if (e.key === ' ') {
        if (selectedEntry && !selectedEntry.isDir) {
          e.preventDefault()
          setPreviewZoomed((v) => !v)
        }
        return
      }
      if (e.key === 'F2' && selectedEntry) {
        e.preventDefault()
        setPromptMode({ kind: 'rename', target: selectedEntry, value: selectedEntry.name })
        return
      }
      if (e.key === 'Delete' && selectedEntry) {
        e.preventDefault()
        setPromptMode({ kind: 'trash', target: selectedEntry })
        return
      }

      if (activePage.focusPane === 'current') {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          if (visibleEntries.length === 0) return
          const curIdx = selectedEntry
            ? visibleEntries.findIndex((x) => x.path.toLowerCase() === selectedEntry.path.toLowerCase())
            : -1
          const next = visibleEntries[Math.min(visibleEntries.length - 1, curIdx + 1)]
          if (next) dispatch({ type: 'select-entry', path: next.path })
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          if (visibleEntries.length === 0) return
          const curIdx = selectedEntry
            ? visibleEntries.findIndex((x) => x.path.toLowerCase() === selectedEntry.path.toLowerCase())
            : visibleEntries.length
          const next = visibleEntries[Math.max(0, curIdx - 1)]
          if (next) dispatch({ type: 'select-entry', path: next.path })
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          if (!selectedEntry) return
          if (selectedEntry.isDir) {
            dispatch({ type: 'navigate-dir', dirPath: selectedEntry.path, focusPane: 'current' })
          } else {
            dispatch({ type: 'set-focus-pane', pane: 'preview' })
          }
        } else if (e.key === 'ArrowLeft' || e.key === 'Backspace') {
          e.preventDefault()
          dispatch({ type: 'go-parent' })
        } else if (e.key === 'Enter' && selectedEntry) {
          e.preventDefault()
          if (selectedEntry.isDir) {
            dispatch({ type: 'navigate-dir', dirPath: selectedEntry.path, focusPane: 'current' })
          } else {
            handleOpenFile(selectedEntry.path)
          }
        }
      } else if (activePage.focusPane === 'preview') {
        if (e.key === 'ArrowLeft' || e.key === 'Backspace') {
          e.preventDefault()
          dispatch({ type: 'set-focus-pane', pane: 'current' })
        } else if (e.key === 'Enter' && selectedEntry && !selectedEntry.isDir) {
          e.preventDefault()
          handleOpenFile(selectedEntry.path)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activePage,
    promptMode,
    editingPath,
    filterOpen,
    previewZoomed,
    visibleEntries,
    selectedEntry,
    dispatch,
    handleOpenFile,
    handleSendToAgent,
    submitPrompt,
    l,
  ])

  const sortLabels: Record<ExplorerSortBy, string> = {
    name: l('名称', 'Name'),
    mtime: l('时间', 'Modified'),
    size: l('大小', 'Size'),
  }

  const breadcrumbs = useMemo(
    () => (activePage ? getPathBreadcrumbs(activePage.currentPath) : []),
    [activePage?.currentPath]
  )

  const handleCommitTreeWidth = useCallback(
    (nextW: number) => {
      void rpc.invoke('explorer.updateConfig', { treeWidthPx: nextW }).catch(() => undefined)
    },
    [rpc]
  )

  const isExpanded = deck.phase === 'expanded'
  const pageCount = deck.pages.length

  return (
    <div className="sa-explorer-root fixed inset-0 overflow-hidden select-none">
      {/* 主题纱幕 */}
      <div
        className="sa-explorer-scrim fixed inset-0"
        data-exiting={exiting}
        onClick={closeExplorer}
      />

      {/* 独立文件牌堆舞台 */}
      <div
        className="sa-explorer-stage fixed inset-0 flex flex-col items-center justify-center pointer-events-none"
        data-exiting={exiting}
      >
        <div
          className="relative w-full h-full flex items-center justify-center"
          style={{
            paddingBottom: isExpanded ? 0 : '54px',
            paddingTop: isExpanded ? 0 : '18px',
          }}
        >
          {deck.pages.map((page, idx) => {
            const offset = idx - deck.activePageIndex
            const depth = Math.abs(offset)
            const isActive = offset === 0
            if (isExpanded && !isActive) return null
            if (depth > 2) return null

            const cardStyle: React.CSSProperties = isExpanded
              ? {
                  width: '100%',
                  height: '100%',
                  transform: 'translate3d(0, 0, 0) scale(1)',
                  zIndex: 20,
                  pointerEvents: 'auto',
                }
              : {
                  width: 'min(88vw, 1380px)',
                  height: 'min(86vh, 860px)',
                  transform: `translate3d(${offset * 52}px, ${depth * 4}px, 0) scale(${1 - depth * 0.045})`,
                  opacity: isActive ? 1 : Math.max(0.45, 0.85 - depth * 0.2),
                  zIndex: 20 - depth,
                  pointerEvents: 'auto',
                  transition:
                    'transform var(--desk-duration-slow) var(--desk-ease-out), opacity var(--desk-duration-base) var(--desk-ease-out)',
                }

            if (!isActive) {
              // 非当前页仅以纯色卡片露边（极简），页名由底部 HUD 标签呈现。
              return (
                <button
                  key={page.id}
                  type="button"
                  onClick={() => dispatch({ type: 'deck-jump', pageIndex: idx })}
                  className="sa-explorer-card cursor-pointer"
                  data-inactive="true"
                  style={cardStyle}
                  title={l('切换到：{path}', 'Switch to: {path}', { path: page.currentPath })}
                  aria-label={l('切换到：{path}', 'Switch to: {path}', { path: page.currentPath })}
                />
              )
            }

            return (
              <div
                key={page.id}
                className="sa-explorer-card flex flex-col"
                data-expanded={isExpanded}
                style={cardStyle}
              >
                {/* 顶部路径与工具栏 */}
                <header
                  className="h-11 px-2 flex items-center gap-1 shrink-0"
                  style={{ borderBottom: '1px solid var(--desk-separator)' }}
                >
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    disabled={page.historyIndex <= 0}
                    onClick={() => dispatch({ type: 'history-nav', dir: 'back' })}
                    title={l('后退 (Alt+←)', 'Back (Alt+←)')}
                  >
                    <ArrowLeft size={14} />
                  </button>
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    disabled={page.historyIndex >= page.history.length - 1}
                    onClick={() => dispatch({ type: 'history-nav', dir: 'forward' })}
                    title={l('前进 (Alt+→)', 'Forward (Alt+→)')}
                  >
                    <ArrowRight size={14} />
                  </button>
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    disabled={!getParentDirPath(page.currentPath)}
                    onClick={() => dispatch({ type: 'go-parent' })}
                    title={l('上一级 (← / Backspace)', 'Parent folder (← / Backspace)')}
                  >
                    <ArrowUp size={14} />
                  </button>

                  {/* 路径面包屑 / 手动输入 */}
                  {editingPath ? (
                    <form
                      className="flex-1 min-w-0"
                      onSubmit={(e) => {
                        e.preventDefault()
                        const next = normalizeFsPath(pathDraft)
                        setEditingPath(false)
                        if (next) dispatch({ type: 'open-path', dirPath: next })
                      }}
                    >
                      <input
                        ref={pathInputRef}
                        value={pathDraft}
                        onChange={(e) => setPathDraft(e.target.value)}
                        onBlur={() => setEditingPath(false)}
                        className="desk-field h-7 text-[12px]"
                        placeholder={l('输入路径并回车…', 'Enter path and press Enter…')}
                      />
                    </form>
                  ) : (
                    <div
                      onDoubleClick={() => setEditingPath(true)}
                      onClick={(e) => {
                        if (e.target === e.currentTarget) setEditingPath(true)
                      }}
                      className="flex-1 min-w-0 h-7 px-1 flex items-center gap-0.5 overflow-x-auto cursor-text"
                      title={l('点击空白处或按 Ctrl+L 编辑路径', 'Click empty space or press Ctrl+L to edit path')}
                    >
                      {breadcrumbs.map((crumb, bi) => (
                        <React.Fragment key={crumb.path}>
                          {bi > 0 && (
                            <ChevronRight
                              size={11}
                              className="shrink-0"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            />
                          )}
                          <button
                            type="button"
                            onClick={() => dispatch({ type: 'navigate-dir', dirPath: crumb.path, focusPane: 'current' })}
                            className="sa-explorer-crumb"
                            data-current={bi === breadcrumbs.length - 1}
                          >
                            {crumb.label}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  {/* 即时过滤框 */}
                  {filterOpen ? (
                    <div className="relative flex items-center w-44 shrink-0">
                      <Search
                        size={12}
                        className="absolute left-2 pointer-events-none"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      />
                      <input
                        ref={filterInputRef}
                        value={page.filterQuery}
                        onChange={(e) => dispatch({ type: 'set-filter', query: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === 'ArrowDown') {
                            e.preventDefault()
                            e.currentTarget.blur()
                            dispatch({ type: 'set-focus-pane', pane: 'current' })
                          }
                        }}
                        placeholder={l('过滤当前目录…', 'Filter current folder…')}
                        className="desk-field h-7 pl-6 pr-6 text-[11.5px]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          dispatch({ type: 'set-filter', query: '' })
                          setFilterOpen(false)
                        }}
                        className="absolute right-1.5 w-4 h-4 flex items-center justify-center rounded cursor-pointer"
                        style={{ color: 'var(--desk-text-secondary)' }}
                        aria-label={l('清空过滤', 'Clear filter')}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="sa-explorer-icon-btn"
                      onClick={() => setFilterOpen(true)}
                      title={l('过滤当前目录 (/)', 'Filter current folder (/)')}
                    >
                      <Search size={13.5} />
                    </button>
                  )}

                  <div className="desk-segmented shrink-0" role="group" aria-label={l('排序方式', 'Sort by')}>
                    {(['name', 'mtime', 'size'] as ExplorerSortBy[]).map((k) => (
                      <button
                        key={k}
                        type="button"
                        className="desk-segmented-item px-2 text-[11.5px]"
                        data-active={page.sortBy === k}
                        onClick={() =>
                          dispatch({
                            type: 'set-sort',
                            sortBy: k,
                            sortDir: k === 'name' ? 'asc' : 'desc',
                          })
                        }
                        title={l('按{field}排序', 'Sort by {field}', { field: sortLabels[k] })}
                      >
                        {sortLabels[k]}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    onClick={() => dispatch({ type: 'set-sort', sortBy: page.sortBy })}
                    title={
                      page.sortDir === 'asc'
                        ? l('当前升序，点击切换降序', 'Ascending — click to sort descending')
                        : l('当前降序，点击切换升序', 'Descending — click to sort ascending')
                    }
                    aria-label={
                      page.sortDir === 'asc' ? l('切换降序', 'Sort descending') : l('切换升序', 'Sort ascending')
                    }
                  >
                    {page.sortDir === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
                  </button>

                  <span className="sa-explorer-toolbar-sep" />

                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    data-active={page.showHidden}
                    onClick={() => {
                      dispatch({ type: 'toggle-hidden' })
                      void rpc
                        .invoke('explorer.updateConfig', { showHidden: !page.showHidden })
                        .catch(() => undefined)
                    }}
                    title={l('显示 / 隐藏点文件', 'Show / hide dotfiles')}
                  >
                    {page.showHidden ? <Eye size={13.5} /> : <EyeOff size={13.5} />}
                  </button>

                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    onClick={() => setPromptMode({ kind: 'mkdir', value: l('新建文件夹', 'New Folder') })}
                    title={l('新建文件夹 (Ctrl+Shift+N)', 'New folder (Ctrl+Shift+N)')}
                  >
                    <FolderPlus size={13.5} />
                  </button>
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    disabled={!selectedEntry}
                    onClick={() =>
                      selectedEntry &&
                      setPromptMode({ kind: 'rename', target: selectedEntry, value: selectedEntry.name })
                    }
                    title={l('重命名 (F2)', 'Rename (F2)')}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    disabled={!selectedEntry}
                    onClick={() =>
                      selectedEntry && setPromptMode({ kind: 'trash', target: selectedEntry })
                    }
                    title={l('移至回收站 (Delete)', 'Move to Recycle Bin (Delete)')}
                  >
                    <Trash2 size={13} />
                  </button>
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    onClick={() => setReloadTick((v) => v + 1)}
                    title={l('刷新 (F5)', 'Refresh (F5)')}
                  >
                    <RefreshCw size={13} />
                  </button>

                  <span className="sa-explorer-toolbar-sep" />

                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    onClick={() => dispatch({ type: 'deck-expand' })}
                    title={isExpanded ? l('恢复卡片 (Win+↓)', 'Restore card (Win+↓)') : l('放大当前页 (Win+↑)', 'Expand page (Win+↑)')}
                  >
                    {isExpanded ? <Minimize2 size={13.5} /> : <Maximize2 size={13.5} />}
                  </button>
                  <button
                    type="button"
                    className="sa-explorer-icon-btn"
                    onClick={closeExplorer}
                    title={l('关闭文件牌堆 (Win+E)', 'Close file deck (Win+E)')}
                    aria-label={l('关闭文件牌堆', 'Close file deck')}
                  >
                    <X size={14} />
                  </button>
                </header>

                {/* 内联新建 / 重命名 / 移至回收站确认栏 */}
                {promptMode && (
                  <div
                    className="px-3 py-2 flex items-center gap-2 text-[12px] shrink-0"
                    style={{
                      background: 'var(--desk-bg-card-solid)',
                      borderBottom: '1px solid var(--desk-separator)',
                    }}
                  >
                    {promptMode.kind === 'trash' ? (
                      <>
                        <span className="flex-1 truncate">
                          {l('确认将 ', 'Move ')}
                          <strong>{promptMode.target.name}</strong>
                          {l(' 移至系统回收站？', ' to the Recycle Bin?')}
                        </span>
                        <button
                          ref={trashConfirmBtnRef}
                          type="button"
                          className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
                          onClick={() => void submitPrompt()}
                        >
                          {l('移至回收站', 'Move to Recycle Bin')}
                        </button>
                        <button
                          type="button"
                          className="desk-btn desk-btn-sm desk-pressable"
                          onClick={() => setPromptMode(null)}
                        >
                          {l('取消', 'Cancel')}
                        </button>
                      </>
                    ) : (
                      <form
                        className="flex-1 flex items-center gap-2"
                        onSubmit={(e) => {
                          e.preventDefault()
                          void submitPrompt()
                        }}
                      >
                        <span className="shrink-0 font-medium">
                          {promptMode.kind === 'mkdir'
                            ? l('新建文件夹：', 'New folder: ')
                            : l('重命名：', 'Rename: ')}
                        </span>
                        <input
                          ref={promptInputRef}
                          value={promptMode.value}
                          onChange={(e) =>
                            setPromptMode({ ...promptMode, value: e.target.value })
                          }
                          className="desk-field h-7 text-[12px] flex-1"
                        />
                        <button
                          type="submit"
                          className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                        >
                          {l('确定', 'OK')}
                        </button>
                        <button
                          type="button"
                          className="desk-btn desk-btn-sm desk-pressable"
                          onClick={() => setPromptMode(null)}
                        >
                          {l('取消', 'Cancel')}
                        </button>
                      </form>
                    )}
                  </div>
                )}

                {/* 主体：最左磁盘栏 + 上级（非根目录） / 当前 / 右栏子目录或文件预览 */}
                <div className="flex-1 min-h-0 flex">
                  {!previewZoomed && (() => {
                    const hasParentDir = Boolean(getParentDirPath(page.currentPath))
                    return (
                      <>
                        <DriveTreePane
                          quickPlaces={quickPlaces}
                          drives={drives}
                          activePath={page.currentPath}
                          focused={page.focusPane === 'tree'}
                          width={treeWidth}
                          onFocusPane={() => dispatch({ type: 'set-focus-pane', pane: 'tree' })}
                          onSelectPath={(dirPath, moveFocus) =>
                            dispatch({
                              type: 'navigate-dir',
                              dirPath,
                              focusPane: moveFocus ? 'current' : 'tree',
                            })
                          }
                          onResizeWidth={setTreeWidth}
                          onResizeCommit={handleCommitTreeWidth}
                        />

                        {/* 左栏：上一级目录（磁盘根目录不显示空占位栏） */}
                        {hasParentDir && (
                          <MillerColumn
                            dirKey={parentListing?.path ?? '__parent_loading__'}
                            entries={parentListing ? visibleParentEntries : []}
                            loading={!parentListing}
                            selectedPath={page.currentPath}
                            dimmed
                            className="sa-explorer-sep-r shrink-0"
                            style={{ width: '21%' }}
                            emptyText={l('无上级项', 'No parent items')}
                            onSelect={(entry) => {
                              if (entry.isDir) {
                                dispatch({ type: 'navigate-dir', dirPath: entry.path, focusPane: 'current' })
                              }
                            }}
                            onOpen={(entry) => {
                              if (entry.isDir) {
                                dispatch({ type: 'navigate-dir', dirPath: entry.path, focusPane: 'current' })
                              } else {
                                handleOpenFile(entry.path)
                              }
                            }}
                          />
                        )}

                        {/* 中栏：当前目录（默认焦点栏） */}
                        <MillerColumn
                          dirKey={page.currentPath}
                          entries={visibleEntries}
                          selectedPath={page.selectedPath}
                          focused={page.focusPane === 'current'}
                          loading={currentLoading}
                          errorText={currentListing?.error}
                          truncated={currentListing?.truncated}
                          totalCount={currentListing?.totalCount}
                          showSize
                          emptyText={
                            page.filterQuery
                              ? l('无匹配项', 'No matching items')
                              : l('此目录为空', 'This folder is empty')
                          }
                          className="sa-explorer-sep-r shrink-0"
                          style={{ width: hasParentDir ? '29%' : '34%' }}
                          onFocus={() => dispatch({ type: 'set-focus-pane', pane: 'current' })}
                          onSelect={(entry) => dispatch({ type: 'select-entry', path: entry.path })}
                          onOpen={(entry) => {
                            if (entry.isDir) {
                              dispatch({ type: 'navigate-dir', dirPath: entry.path, focusPane: 'current' })
                            } else {
                              handleOpenFile(entry.path)
                            }
                          }}
                        />
                      </>
                    )
                  })()}

                  {/* 右栏：选中文件夹的子目录 或 选中文件富预览 */}
                  <FilePreviewPane
                    selectedEntry={selectedEntry}
                    childListing={childListing}
                    childLoading={childLoading}
                    preview={preview}
                    previewLoading={previewLoading}
                    currentDrive={currentDrive}
                    focused={page.focusPane === 'preview'}
                    zoomed={previewZoomed}
                    onToggleZoom={() => setPreviewZoomed((v) => !v)}
                    onFocus={() => dispatch({ type: 'set-focus-pane', pane: 'preview' })}
                    onEnterChild={(entry) => {
                      if (selectedEntry?.isDir) {
                        if (entry.isDir) {
                          dispatch({ type: 'navigate-dir', dirPath: entry.path, focusPane: 'current' })
                        } else {
                          dispatch({
                            type: 'navigate-dir',
                            dirPath: selectedEntry.path,
                            selectedPath: entry.path,
                            focusPane: 'current',
                          })
                        }
                      }
                    }}
                    onOpenFile={handleOpenFile}
                    onReveal={handleReveal}
                    onCopyPath={handleCopyPath}
                    onSendToAgent={handleSendToAgent}
                  />
                </div>

                {/* 底部状态栏 */}
                <footer
                  className="h-7 px-3 flex items-center justify-between gap-3 text-[11px] shrink-0"
                  style={{
                    borderTop: '1px solid var(--desk-separator)',
                    color: 'var(--desk-text-secondary)',
                  }}
                >
                  <span className="truncate tabular-nums">
                    {l('{count} 项', '{count} items', { count: visibleEntries.length })}
                    {selectedEntry ? ` · ${selectedEntry.name}` : ''}
                    {toast ? ` · ${toast}` : ''}
                  </span>
                  <span className="hidden md:inline shrink-0 text-[10.5px]">
                    {l(
                      '↑↓ 移动 · ← 上级 · →/Enter 进入 · Tab 切磁盘栏 · / 过滤 · Ctrl+T 新页 · Ctrl+Enter 发给智体',
                      '↑↓ Move · ← Parent · →/Enter Open · Tab Sidebar · / Filter · Ctrl+T New Tab · Ctrl+Enter Ask Agent'
                    )}
                  </span>
                </footer>
              </div>
            )
          })}
        </div>

        {/* 独立文件牌堆底部多页 HUD 胶囊 */}
        {!isExpanded && (
          <div className="fixed bottom-2.5 left-0 right-0 flex justify-center pointer-events-none z-30">
            <div className="sa-explorer-hud pointer-events-auto h-9 px-1.5 flex items-center gap-1 max-w-[92vw] text-[11.5px]">
              <button
                type="button"
                className="sa-explorer-icon-btn"
                style={{ width: 24, height: 24, borderRadius: 999 }}
                disabled={deck.activePageIndex <= 0}
                onClick={() => dispatch({ type: 'deck-nav', dir: 'l' })}
                title={l('上一页 (Win+←)', 'Previous page (Win+←)')}
              >
                <ChevronLeft size={13} />
              </button>

              <div className="flex items-center gap-1 overflow-x-auto max-w-[55vw]">
                {deck.pages.map((p, idx) => {
                  const active = idx === deck.activePageIndex
                  const label = getPathBaseName(p.currentPath) || p.currentPath
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => dispatch({ type: 'deck-jump', pageIndex: idx })}
                      className="sa-explorer-hud-tab"
                      data-active={active}
                      title={p.currentPath}
                    >
                      <span className="max-w-[120px] truncate">{label}</span>
                      {active && pageCount > 1 && (
                        <span
                          role="button"
                          tabIndex={-1}
                          onClick={(e) => {
                            e.stopPropagation()
                            dispatch({ type: 'close-page', pageIndex: idx })
                          }}
                          className="opacity-70 hover:opacity-100"
                          title={l('关闭此页 (Ctrl+W)', 'Close tab (Ctrl+W)')}
                        >
                          <X size={10} />
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              <button
                type="button"
                className="sa-explorer-icon-btn"
                style={{ width: 24, height: 24, borderRadius: 999 }}
                disabled={deck.activePageIndex >= pageCount - 1}
                onClick={() => dispatch({ type: 'deck-nav', dir: 'r' })}
                title={l('下一页 (Win+→)', 'Next page (Win+→)')}
              >
                <ChevronRight size={13} />
              </button>

              <span className="sa-explorer-toolbar-sep" />

              <button
                type="button"
                className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill desk-pressable text-[11px]"
                onClick={() => dispatch({ type: 'add-page' })}
                title={l('在独立文件牌堆新建页 (Ctrl+T)', 'Open new tab in file deck (Ctrl+T)')}
              >
                <Plus size={12} /> {l('新页', 'New')}
              </button>

              <span
                className="text-[10.5px] tabular-nums px-1"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {deck.activePageIndex + 1}/{pageCount}
              </span>
              <span
                className="hidden lg:inline text-[10px] pr-1.5"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {l('Win+←/→ 翻页 · Win+↑ 放大 · Win+E 关闭', 'Win+←/→ Page · Win+↑ Expand · Win+E Close')}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
