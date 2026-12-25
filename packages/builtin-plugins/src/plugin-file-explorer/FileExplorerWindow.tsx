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
import './parchment.css'

export interface FileExplorerRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

export interface FileExplorerWindowProps {
  rpc: FileExplorerRpcLike
}

const SORT_LABELS: Record<ExplorerSortBy, string> = {
  name: '名称',
  mtime: '修改时间',
  size: '大小',
}

export const FileExplorerWindow: React.FC<FileExplorerWindowProps> = ({ rpc }) => {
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

  // 轻量记忆当前所在目录（仅初始化完成后防抖持久化，避免启动期覆盖 lastDirPath）
  useEffect(() => {
    if (!initialized || !activePage?.currentPath) return
    const timer = window.setTimeout(() => {
      void rpc
        .invoke('explorer.updateConfig', { lastDirPath: activePage.currentPath })
        .catch(() => undefined)
    }, 350)
    return () => window.clearTimeout(timer)
  }, [rpc, initialized, activePage?.currentPath])

  // 加载当前目录与上级目录（仅当次 reloadTick 变更时绕过 LRU 缓存）
  useEffect(() => {
    if (!initialized || !activePage?.currentPath) return
    const curSeq = ++curSeqRef.current
    const parentSeq = ++parentSeqRef.current
    const dir = activePage.currentPath
    const parentDir = getParentDirPath(dir)
    const bypass = reloadTick !== lastCurReloadTickRef.current
    lastCurReloadTickRef.current = reloadTick

    setCurrentLoading(true)
    void listDirRpc(dir, { bypassCache: bypass, showHidden: activePage.showHidden })
      .then((res) => {
        if (curSeq !== curSeqRef.current) return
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
      })
      .catch(() => {
        if (curSeq === curSeqRef.current) setCurrentLoading(false)
      })

    if (!parentDir) {
      setParentListing(null)
    } else {
      void listDirRpc(parentDir, { bypassCache: bypass, showHidden: activePage.showHidden })
        .then((res) => {
          if (parentSeq !== parentSeqRef.current) return
          setParentListing(res)
        })
        .catch(() => {
          if (parentSeq === parentSeqRef.current) setParentListing(null)
        })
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
      showToast('已复制路径')
    },
    [rpc, showToast]
  )

  const handleSendToAgent = useCallback(
    (targetPath: string) => {
      void rpc
        .invoke('shell.toggleOverlay', 'agent', {
          initialPrompt: `请帮我查看并处理路径：${targetPath}`,
          autoSend: false,
        })
        .catch(() => undefined)
    },
    [rpc]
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
        showToast('已创建文件夹')
      } else {
        showToast(res.error ?? '创建失败')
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
        showToast('已重命名')
      } else {
        showToast(res.error ?? '重命名失败')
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
        showToast('已移至回收站')
      } else {
        showToast(res.error ?? '删除失败')
      }
    }
  }, [promptMode, activePage, rpc, dispatch, showToast])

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
        setPromptMode({ kind: 'mkdir', value: '新建文件夹' })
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
  ])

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
    <div className="sa-parchment-root fixed inset-0 overflow-hidden select-none">
      {/* 暖暗纱幕 */}
      <div
        className="sa-parchment-scrim fixed inset-0"
        data-exiting={exiting}
        onClick={closeExplorer}
      />

      {/* 独立文件牌堆舞台 */}
      <div
        className="sa-parchment-stage fixed inset-0 flex flex-col items-center justify-center pointer-events-none"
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
                  borderRadius: 0,
                  transform: 'translate3d(0, 0, 0) scale(1)',
                  zIndex: 20,
                  pointerEvents: 'auto',
                }
              : {
                  width: 'min(88vw, 1380px)',
                  height: 'min(86vh, 860px)',
                  borderRadius: '14px',
                  transform: `translate3d(${offset * 52}px, ${depth * 4}px, 0) scale(${1 - depth * 0.045})`,
                  opacity: isActive ? 1 : Math.max(0.45, 0.85 - depth * 0.2),
                  zIndex: 20 - depth,
                  pointerEvents: 'auto',
                  transition: 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease',
                }

            if (!isActive) {
              return (
                <button
                  key={page.id}
                  type="button"
                  onClick={() => dispatch({ type: 'deck-jump', pageIndex: idx })}
                  className="sa-parchment-folio absolute cursor-pointer"
                  style={cardStyle}
                  title={`切换到：${page.currentPath}`}
                >
                  <div
                    className="h-10 px-4 flex items-center gap-2 text-[12.5px] font-medium"
                    style={{
                      background: 'var(--p-chrome)',
                      borderBottom: '1px solid var(--p-border)',
                      fontFamily: 'var(--p-serif)',
                      color: 'var(--p-ink-muted)',
                    }}
                  >
                    <span className="truncate">{getPathBaseName(page.currentPath) || page.currentPath}</span>
                  </div>
                </button>
              )
            }

            return (
              <div
                key={page.id}
                className="sa-parchment-folio absolute flex flex-col"
                style={cardStyle}
              >
                {/* 顶部路径与工具栏 */}
                <header
                  className="h-11 px-2.5 flex items-center gap-1.5 shrink-0"
                  style={{
                    background: 'var(--p-chrome)',
                    borderBottom: '1px solid var(--p-border)',
                  }}
                >
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    disabled={page.historyIndex <= 0}
                    onClick={() => dispatch({ type: 'history-nav', dir: 'back' })}
                    title="后退 (Alt+←)"
                  >
                    <ArrowLeft size={13.5} />
                  </button>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    disabled={page.historyIndex >= page.history.length - 1}
                    onClick={() => dispatch({ type: 'history-nav', dir: 'forward' })}
                    title="前进 (Alt+→)"
                  >
                    <ArrowRight size={13.5} />
                  </button>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    disabled={!getParentDirPath(page.currentPath)}
                    onClick={() => dispatch({ type: 'go-parent' })}
                    title="上一级 (← / Backspace)"
                  >
                    <ArrowUp size={13.5} />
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
                        className="sa-parchment-input w-full h-7"
                        placeholder="输入路径并回车…"
                      />
                    </form>
                  ) : (
                    <div
                      onDoubleClick={() => setEditingPath(true)}
                      onClick={(e) => {
                        if (e.target === e.currentTarget) setEditingPath(true)
                      }}
                      className="flex-1 min-w-0 h-7 px-2 rounded-md flex items-center gap-0.5 overflow-x-auto cursor-text"
                      style={{
                        background: 'rgba(255, 252, 245, 0.56)',
                        border: '1px solid var(--p-border)',
                        fontFamily: 'var(--p-serif)',
                      }}
                      title="点击或按 Ctrl+L 编辑路径"
                    >
                      {breadcrumbs.map((crumb, bi) => (
                        <React.Fragment key={crumb.path}>
                          {bi > 0 && (
                            <ChevronRight
                              size={11}
                              className="shrink-0"
                              style={{ color: 'var(--p-ink-faint)' }}
                            />
                          )}
                          <button
                            type="button"
                            onClick={() => dispatch({ type: 'navigate-dir', dirPath: crumb.path, focusPane: 'current' })}
                            className="px-1 py-0.5 rounded text-[12px] whitespace-nowrap hover:bg-[rgba(166,128,78,0.14)] cursor-pointer"
                            style={{
                              fontWeight: bi === breadcrumbs.length - 1 ? 600 : 400,
                              color: bi === breadcrumbs.length - 1 ? 'var(--p-ink)' : 'var(--p-ink-muted)',
                            }}
                          >
                            {crumb.label}
                          </button>
                        </React.Fragment>
                      ))}
                    </div>
                  )}

                  {/* 即时过滤框 */}
                  {filterOpen ? (
                    <div className="relative flex items-center w-40 shrink-0">
                      <Search
                        size={12}
                        className="absolute left-2 pointer-events-none"
                        style={{ color: 'var(--p-ink-faint)' }}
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
                        placeholder="过滤当前目录…"
                        className="sa-parchment-input w-full h-7 pl-6 pr-6 text-[11.5px]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          dispatch({ type: 'set-filter', query: '' })
                          setFilterOpen(false)
                        }}
                        className="absolute right-1.5 opacity-60 hover:opacity-100 cursor-pointer"
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="sa-parchment-btn w-7 p-0"
                      onClick={() => setFilterOpen(true)}
                      title="过滤当前目录 (/)"
                    >
                      <Search size={13} />
                    </button>
                  )}

                  <select
                    value={page.sortBy}
                    onChange={(e) => {
                      const nextBy = e.target.value as ExplorerSortBy
                      dispatch({
                        type: 'set-sort',
                        sortBy: nextBy,
                        sortDir: nextBy === 'name' ? 'asc' : 'desc',
                      })
                    }}
                    className="sa-parchment-input h-7 text-[11.5px] px-1.5 cursor-pointer"
                    title="排序方式"
                  >
                    {(['name', 'mtime', 'size'] as ExplorerSortBy[]).map((k) => (
                      <option key={k} value={k}>
                        {SORT_LABELS[k]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    onClick={() => dispatch({ type: 'set-sort', sortBy: page.sortBy })}
                    title={page.sortDir === 'asc' ? '当前升序，点击切换降序' : '当前降序，点击切换升序'}
                    aria-label={page.sortDir === 'asc' ? '切换降序' : '切换升序'}
                  >
                    {page.sortDir === 'asc' ? <ArrowUp size={12.5} /> : <ArrowDown size={12.5} />}
                  </button>

                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    data-active={page.showHidden}
                    onClick={() => {
                      dispatch({ type: 'toggle-hidden' })
                      void rpc
                        .invoke('explorer.updateConfig', { showHidden: !page.showHidden })
                        .catch(() => undefined)
                    }}
                    title="显示 / 隐藏点文件"
                  >
                    {page.showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
                  </button>

                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    onClick={() => setPromptMode({ kind: 'mkdir', value: '新建文件夹' })}
                    title="新建文件夹 (Ctrl+Shift+N)"
                  >
                    <FolderPlus size={13} />
                  </button>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    disabled={!selectedEntry}
                    onClick={() =>
                      selectedEntry &&
                      setPromptMode({ kind: 'rename', target: selectedEntry, value: selectedEntry.name })
                    }
                    title="重命名 (F2)"
                  >
                    <Pencil size={12.5} />
                  </button>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    disabled={!selectedEntry}
                    onClick={() =>
                      selectedEntry && setPromptMode({ kind: 'trash', target: selectedEntry })
                    }
                    title="移至回收站 (Delete)"
                  >
                    <Trash2 size={12.5} />
                  </button>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    onClick={() => setReloadTick((v) => v + 1)}
                    title="刷新 (F5)"
                  >
                    <RefreshCw size={12.5} />
                  </button>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    onClick={() => dispatch({ type: 'deck-expand' })}
                    title={isExpanded ? '恢复卡片 (Win+↓)' : '放大当前页 (Win+↑)'}
                  >
                    {isExpanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                  </button>
                  <button
                    type="button"
                    className="sa-parchment-btn w-7 p-0"
                    onClick={closeExplorer}
                    title="关闭文件牌堆 (Win+E)"
                    aria-label="关闭文件牌堆"
                  >
                    <X size={14} />
                  </button>
                </header>

                {/* 内联新建 / 重命名 / 移至回收站确认栏 */}
                {promptMode && (
                  <div
                    className="px-3 py-2 flex items-center gap-2 text-[12px] shrink-0"
                    style={{
                      background: 'var(--p-select-inactive)',
                      borderBottom: '1px solid var(--p-border-strong)',
                    }}
                  >
                    {promptMode.kind === 'trash' ? (
                      <>
                        <span className="flex-1 truncate">
                          确认将 <strong>{promptMode.target.name}</strong> 移至系统回收站？
                        </span>
                        <button
                          ref={trashConfirmBtnRef}
                          type="button"
                          className="sa-parchment-btn sa-parchment-btn-danger"
                          onClick={() => void submitPrompt()}
                        >
                          移至回收站
                        </button>
                        <button
                          type="button"
                          className="sa-parchment-btn"
                          onClick={() => setPromptMode(null)}
                        >
                          取消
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
                          {promptMode.kind === 'mkdir' ? '新建文件夹：' : '重命名：'}
                        </span>
                        <input
                          ref={promptInputRef}
                          value={promptMode.value}
                          onChange={(e) =>
                            setPromptMode({ ...promptMode, value: e.target.value })
                          }
                          className="sa-parchment-input flex-1 h-7"
                        />
                        <button type="submit" className="sa-parchment-btn sa-parchment-btn-primary">
                          确定
                        </button>
                        <button
                          type="button"
                          className="sa-parchment-btn"
                          onClick={() => setPromptMode(null)}
                        >
                          取消
                        </button>
                      </form>
                    )}
                  </div>
                )}

                {/* 四区主体：最左磁盘树 + 上级 / 当前 / 右栏子目录或文件预览 */}
                <div className="flex-1 min-h-0 flex">
                  {!previewZoomed && (
                    <>
                      <DriveTreePane
                        quickPlaces={quickPlaces}
                        drives={drives}
                        activePath={page.currentPath}
                        focused={page.focusPane === 'tree'}
                        width={treeWidth}
                        showHidden={page.showHidden}
                        reloadTick={reloadTick}
                        listDirs={(d, opts) =>
                          listDirRpc(d, {
                            bypassCache: opts?.bypassCache,
                            showHidden: page.showHidden,
                          })
                        }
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

                      {/* 左栏：上一级目录 */}
                      {parentListing ? (
                        <MillerColumn
                          dirKey={parentListing.path}
                          entries={visibleParentEntries}
                          selectedPath={page.currentPath}
                          inactiveHighlight
                          background="var(--p-parent)"
                          className="sa-parchment-fold-r shrink-0"
                          style={{ width: '21%' }}
                          emptyText="无上级项"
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
                      ) : (
                        <div
                          className="sa-parchment-fold-r shrink-0 p-3 flex flex-col justify-center items-center text-center gap-1.5"
                          style={{ width: '18%', background: 'var(--p-parent)', color: 'var(--p-ink-muted)' }}
                        >
                          <div className="text-[12.5px] font-semibold" style={{ fontFamily: 'var(--p-serif)', color: 'var(--p-ink)' }}>
                            {currentDrive?.displayName ?? page.currentPath}
                          </div>
                          <div className="text-[11px]">{currentDrive?.fileSystem ?? '根目录'}</div>
                        </div>
                      )}

                      {/* 中栏：当前目录（默认焦点栏） */}
                      <MillerColumn
                        dirKey={page.currentPath}
                        entries={visibleEntries}
                        selectedPath={page.selectedPath}
                        focused={page.focusPane === 'current'}
                        background="var(--p-main)"
                        loading={currentLoading}
                        errorText={currentListing?.error}
                        truncated={currentListing?.truncated}
                        totalCount={currentListing?.totalCount}
                        showSize
                        emptyText={page.filterQuery ? '无匹配项' : '此目录为空'}
                        className="sa-parchment-fold-r shrink-0"
                        style={{ width: '29%' }}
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
                  )}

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
                    background: 'var(--p-chrome)',
                    borderTop: '1px solid var(--p-border)',
                    color: 'var(--p-ink-muted)',
                  }}
                >
                  <span className="truncate tabular-nums">
                    {visibleEntries.length} 项
                    {selectedEntry ? ` · ${selectedEntry.name}` : ''}
                    {toast ? ` · ${toast}` : ''}
                  </span>
                  <span className="hidden md:inline shrink-0 text-[10.5px]" style={{ color: 'var(--p-ink-faint)' }}>
                    ↑↓ 移动 · ← 上级 · →/Enter 进入 · Tab 切磁盘树 · / 过滤 · Ctrl+T 新页 · Ctrl+Enter 发给智体
                  </span>
                </footer>
              </div>
            )
          })}
        </div>

        {/* 独立文件牌堆底部羊皮纸 HUD 胶囊 */}
        {!isExpanded && (
          <div className="fixed bottom-2.5 left-0 right-0 flex justify-center pointer-events-none z-30">
            <div className="sa-parchment-hud pointer-events-auto h-9 px-2 rounded-full flex items-center gap-1 max-w-[92vw] text-[11.5px]">
              <button
                type="button"
                className="sa-parchment-btn w-6 h-6 p-0 rounded-full"
                disabled={deck.activePageIndex <= 0}
                onClick={() => dispatch({ type: 'deck-nav', dir: 'l' })}
                title="上一页 (Win+←)"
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
                      className="h-6 px-2.5 rounded-full flex items-center gap-1.5 cursor-pointer shrink-0 transition-colors"
                      style={{
                        background: active ? 'var(--p-accent)' : 'transparent',
                        color: active ? '#faf4e8' : 'var(--p-ink-muted)',
                        fontFamily: 'var(--p-serif)',
                      }}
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
                          className="opacity-75 hover:opacity-100"
                          title="关闭此页 (Ctrl+W)"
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
                className="sa-parchment-btn w-6 h-6 p-0 rounded-full"
                disabled={deck.activePageIndex >= pageCount - 1}
                onClick={() => dispatch({ type: 'deck-nav', dir: 'r' })}
                title="下一页 (Win+→)"
              >
                <ChevronRight size={13} />
              </button>

              <span className="w-px h-3.5 mx-0.5" style={{ background: 'var(--p-border-strong)' }} />

              <button
                type="button"
                className="sa-parchment-btn h-6 px-2 rounded-full text-[11px]"
                onClick={() => dispatch({ type: 'add-page' })}
                title="在独立文件牌堆新建页 (Ctrl+T)"
              >
                <Plus size={12} /> 新页
              </button>

              <span className="text-[10.5px] tabular-nums px-1" style={{ color: 'var(--p-ink-muted)' }}>
                {deck.activePageIndex + 1}/{pageCount}
              </span>
              <span className="hidden lg:inline text-[10px] pr-1.5" style={{ color: 'var(--p-ink-faint)' }}>
                Win+←/→ 翻页 · Win+↑ 放大 · Win+E 关闭
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
