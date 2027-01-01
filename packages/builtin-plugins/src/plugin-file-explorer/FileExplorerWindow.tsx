import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
  isWindowsStylePath,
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
import { ExplorerContextMenu, type ExplorerContextTarget } from './ExplorerContextMenu'
import { useI18n } from '../i18n'
import './explorer.css'

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

export interface FileExplorerRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

export interface FileExplorerWindowProps {
  rpc: FileExplorerRpcLike
  /** 为 true 时在首屏状态与目录预水合完成前暂不挂载 DOM，消除独立窗口首帧 C:\ / 空目录跳变闪烁；默认 false 以保持同步 SSR 单测兼容。 */
  deferUntilInitialized?: boolean
  /** 首帧真实内容提交并完成首轮绘制时机回调（供宿主窗口揭幕）。 */
  onReady?: () => void
}

export const FileExplorerWindow: React.FC<FileExplorerWindowProps> = ({
  rpc,
  deferUntilInitialized = false,
  onReady,
}) => {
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
    | { kind: 'mkdir'; dirPath: string; value: string }
    | { kind: 'mkfile'; dirPath: string; value: string }
    | { kind: 'rename'; target: ExplorerEntry; value: string }
    | { kind: 'trash'; target: ExplorerEntry }
    | null
  >(null)
  const [contextMenu, setContextMenu] = useState<{
    target: ExplorerContextTarget
    x: number
    y: number
    screenX: number
    screenY: number
  } | null>(null)
  const [clipboardState, setClipboardState] = useState<{
    effect: 'copy' | 'cut' | 'none'
    paths: string[]
  }>({ effect: 'none', paths: [] })
  const [toast, setToast] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  const curSeqRef = useRef(0)
  const parentSeqRef = useRef(0)
  const rightSeqRef = useRef(0)
  const lastCurReloadTickRef = useRef(0)
  const lastRightReloadTickRef = useRef(0)
  const initializedRef = useRef(false)
  const readyNotifiedRef = useRef(false)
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
  const previewRef = useRef<ExplorerPreviewResult | null>(null)
  previewRef.current = preview
  const lastShowHiddenRef = useRef<boolean | null>(null)
  const lastRememberedDirRef = useRef<string>('')

  const activePage = deck.pages[deck.activePageIndex] ?? deck.pages[0]

  useEffect(() => {
    setContextMenu(null)
  }, [activePage?.id, activePage?.currentPath])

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
    async (
      rawPath: string,
      showHidden?: boolean
    ): Promise<{
      dirPath: string
      selectedPath: string | null
      listing?: ExplorerDirListing | null
    }> => {
      const norm = normalizeFsPath(rawPath)
      const parent = getParentDirPath(norm)
      try {
        const res = await listDirRpc(
          norm,
          showHidden === undefined ? undefined : { showHidden }
        )
        if (!res.error) return { dirPath: norm, selectedPath: null, listing: res }
      } catch {
        // 视作文件路径回退到父目录
      }
      if (parent) return { dirPath: parent, selectedPath: norm, listing: null }
      return { dirPath: norm, selectedPath: null, listing: null }
    },
    [listDirRpc]
  )

  // 初始化磁盘、快捷位置与首屏目录树（并原子消费 pendingOpenPath，预水合完成后再提交首帧）
  useEffect(() => {
    let cancelled = false
    const raceWithTimeout = <T,>(promise: Promise<T>, ms: number): Promise<{ timedOut: boolean; value: T | null }> =>
      new Promise((resolve) => {
        let settled = false
        const timer = window.setTimeout(() => {
          if (settled) return
          settled = true
          resolve({ timedOut: true, value: null })
        }, ms)
        promise
          .then((value) => {
            if (settled) return
            settled = true
            window.clearTimeout(timer)
            resolve({ timedOut: false, value })
          })
          .catch(() => {
            if (settled) return
            settled = true
            window.clearTimeout(timer)
            resolve({ timedOut: false, value: null })
          })
      })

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
      const cfg = stateRes?.config ?? DEFAULT_EXPLORER_CONFIG
      lastRememberedDirRef.current = cfg.lastDirPath || ''
      const queuedPath = queuedOpenPathRef.current ?? stateRes?.pendingOpenPath ?? null
      queuedOpenPathRef.current = null
      let initDir =
        cfg.lastDirPath ||
        drivesRes?.quickPlaces?.[0]?.path ||
        drivesRes?.drives?.[0]?.rootPath ||
        'C:\\'
      let initSelected: string | null = null
      let preloadedCurrentListing: ExplorerDirListing | null = null
      if (queuedPath) {
        const resolved = await resolveOpenTarget(queuedPath, cfg.showHidden)
        if (cancelled) return
        initDir = resolved.dirPath || initDir
        initSelected = resolved.selectedPath
        if (
          resolved.listing &&
          !resolved.listing.error &&
          toFsPathKey(resolved.listing.path) === toFsPathKey(initDir)
        ) {
          preloadedCurrentListing = resolved.listing
        }
      }

      const parentDir = getParentDirPath(initDir)
      const [initCurrentListing, initParentListing] = await Promise.all([
        preloadedCurrentListing
          ? Promise.resolve(preloadedCurrentListing)
          : listDirRpc(initDir, { showHidden: cfg.showHidden }).catch(() => null),
        parentDir
          ? listDirRpc(parentDir, { showHidden: cfg.showHidden }).catch(() => null)
          : Promise.resolve(null),
      ])
      if (cancelled) return

      const initSorted =
        initCurrentListing && !initCurrentListing.error
          ? sortAndFilterExplorerEntries(initCurrentListing.entries, {
              filterQuery: '',
              sortBy: 'name',
              sortDir: 'asc',
              showHidden: cfg.showHidden,
            })
          : []
      const effectiveSelectedEntry =
        resolveVisibleSelectedEntry(initSorted, initSelected) ?? initSorted[0] ?? null
      const effectiveSelectedPath = effectiveSelectedEntry?.path ?? initSelected

      let initChildListing: ExplorerDirListing | null = null
      let initPreview: ExplorerPreviewResult | null = null
      let initChildLoading = false
      let initPreviewLoading = false
      if (effectiveSelectedEntry) {
        if (effectiveSelectedEntry.isDir) {
          const raced = await raceWithTimeout(
            listDirRpc(effectiveSelectedEntry.path, { showHidden: cfg.showHidden }).catch(() => null),
            120
          )
          if (cancelled) return
          if (raced.timedOut) {
            initChildLoading = true
          } else {
            initChildListing = raced.value
          }
        } else {
          const raced = await raceWithTimeout(
            rpc
              .invoke<ExplorerPreviewResult>('explorer.previewFile', effectiveSelectedEntry.path)
              .catch(() => null),
            120
          )
          if (cancelled) return
          if (raced.timedOut) {
            initPreviewLoading = true
          } else {
            initPreview = raced.value
          }
        }
      }

      const initDeck = createInitialExplorerDeck(initDir, {
        selectedPath: effectiveSelectedPath,
        showHidden: cfg.showHidden,
      })

      if (drivesRes) {
        setQuickPlaces(drivesRes.quickPlaces)
        setDrives(drivesRes.drives)
      }
      setTreeWidth(cfg.treeWidthPx || DEFAULT_EXPLORER_CONFIG.treeWidthPx)
      currentListingRef.current = initCurrentListing
      parentListingRef.current = initParentListing
      childListingRef.current = initChildListing
      previewRef.current = initPreview
      lastShowHiddenRef.current = cfg.showHidden
      deckRef.current = initDeck
      initializedRef.current = true
      setCurrentListing(initCurrentListing)
      setParentListing(initParentListing)
      setChildListing(initChildListing)
      setPreview(initPreview)
      setCurrentLoading(false)
      setChildLoading(initChildLoading)
      setPreviewLoading(initPreviewLoading)
      setDeck(initDeck)
      setInitialized(true)

      const latePath = queuedOpenPathRef.current
      if (latePath) {
        queuedOpenPathRef.current = null
        void resolveOpenTarget(latePath, cfg.showHidden).then((resolved) => {
          if (cancelled) return
          dispatch({
            type: 'open-path',
            dirPath: resolved.dirPath,
            selectedPath: resolved.selectedPath ?? undefined,
          })
        })
      }
    })()

    return () => {
      cancelled = true
    }
  }, [rpc, resolveOpenTarget, listDirRpc, dispatch])

  useIsomorphicLayoutEffect(() => {
    if (!initialized || readyNotifiedRef.current) return
    readyNotifiedRef.current = true
    if (!onReady) return
    let settled = false
    const fire = () => {
      if (settled) return
      settled = true
      onReady()
    }
    const raf =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(fire)
        : null
    const timer = typeof window !== 'undefined' ? window.setTimeout(fire, 48) : null
    return () => {
      if (raf !== null && typeof window !== 'undefined') window.cancelAnimationFrame(raf)
      if (timer !== null && typeof window !== 'undefined') window.clearTimeout(timer)
    }
  }, [initialized, onReady])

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
        ? prevCurrent && !prevCurrent.error && toFsPathKey(prevCurrent.path) === dirKey
          ? prevCurrent
          : prevChild && !prevChild.error && toFsPathKey(prevChild.path) === dirKey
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
    const selectedKey = toFsPathKey(selectedEntry.path)
    if (!bypass) {
      if (
        selectedEntry.isDir &&
        childListingRef.current &&
        !childListingRef.current.error &&
        toFsPathKey(childListingRef.current.path) === selectedKey
      ) {
        setPreview(null)
        setChildLoading(false)
        setPreviewLoading(false)
        return
      }
      if (
        !selectedEntry.isDir &&
        previewRef.current &&
        toFsPathKey(previewRef.current.path) === selectedKey
      ) {
        setChildListing(null)
        setPreviewLoading(false)
        setChildLoading(false)
        return
      }
    }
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

  const refreshClipboard = useCallback(async () => {
    try {
      const res = await rpc.invoke<{ effect: 'copy' | 'cut' | 'none'; paths: string[] }>(
        'explorer.getFileClipboard'
      )
      if (res && Array.isArray(res.paths)) {
        setClipboardState(res)
      }
    } catch {
      // 忽略剪贴板探测异常
    }
  }, [rpc])

  const cutPathKeys = useMemo(() => {
    if (clipboardState.effect !== 'cut') return new Set<string>()
    return new Set(clipboardState.paths.map((p) => toFsPathKey(p)))
  }, [clipboardState])

  const openContextMenu = useCallback(
    (e: React.MouseEvent, target: ExplorerContextTarget) => {
      setContextMenu({
        target,
        x: e.clientX,
        y: e.clientY,
        screenX: e.screenX,
        screenY: e.screenY,
      })
      void refreshClipboard()
    },
    [refreshClipboard]
  )

  const handleCut = useCallback(
    async (entry: ExplorerEntry) => {
      const res = await rpc
        .invoke<{ ok: boolean; effect: 'copy' | 'cut' | 'none'; paths: string[] }>(
          'explorer.setFileClipboard',
          'cut',
          [entry.path]
        )
        .catch(() => null)
      if (res?.ok) {
        setClipboardState({ effect: res.effect, paths: res.paths })
        showToast(l('已剪切', 'Cut'))
      }
    },
    [rpc, showToast, l]
  )

  const handleCopy = useCallback(
    async (entry: ExplorerEntry) => {
      const res = await rpc
        .invoke<{ ok: boolean; effect: 'copy' | 'cut' | 'none'; paths: string[] }>(
          'explorer.setFileClipboard',
          'copy',
          [entry.path]
        )
        .catch(() => null)
      if (res?.ok) {
        setClipboardState({ effect: res.effect, paths: res.paths })
        showToast(l('已复制', 'Copied'))
      }
    },
    [rpc, showToast, l]
  )

  const handlePaste = useCallback(
    async (dirPath: string) => {
      const res = await rpc
        .invoke<{ ok: boolean; paths?: string[]; error?: string }>('explorer.pasteFiles', dirPath)
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      void refreshClipboard()
      if (res.ok) {
        setReloadTick((v) => v + 1)
        const firstPath = 'paths' in res ? res.paths?.[0] : undefined
        if (firstPath && toFsPathKey(dirPath) === toFsPathKey(activePage?.currentPath ?? '')) {
          dispatch({ type: 'select-entry', path: firstPath })
        }
        showToast(l('已粘贴', 'Pasted'))
      } else {
        showToast(res.error ?? l('粘贴失败', 'Paste failed'))
      }
    },
    [rpc, refreshClipboard, activePage?.currentPath, dispatch, showToast, l]
  )

  const handleOpenWith = useCallback(
    async (entry: ExplorerEntry) => {
      const res = await rpc
        .invoke<{ ok: boolean; error?: string }>('explorer.openWith', entry.path)
        .catch(() => null)
      if (res && !res.ok) {
        showToast(res.error ?? l('无法打开选择程序对话框', 'Cannot open Open With dialog'))
      }
    },
    [rpc, showToast, l]
  )

  const handleOpenInTerminal = useCallback(
    async (dirPath: string) => {
      const res = await rpc
        .invoke<{ ok: boolean; error?: string }>('explorer.openInTerminal', dirPath)
        .catch(() => null)
      if (res && !res.ok) {
        showToast(res.error ?? l('无法打开终端', 'Cannot open Terminal'))
      }
    },
    [rpc, showToast, l]
  )

  const handleCompress = useCallback(
    async (entry: ExplorerEntry) => {
      const res = await rpc
        .invoke<{ ok: boolean; path?: string; error?: string }>('explorer.compressToZip', [
          entry.path,
        ])
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      if (res.ok) {
        setReloadTick((v) => v + 1)
        if ('path' in res && res.path) dispatch({ type: 'select-entry', path: res.path })
        showToast(l('已压缩为 ZIP 文件', 'Compressed to ZIP'))
      } else {
        showToast(res.error ?? l('压缩失败', 'Compression failed'))
      }
    },
    [rpc, dispatch, showToast, l]
  )

  const handleExtract = useCallback(
    async (entry: ExplorerEntry) => {
      const res = await rpc
        .invoke<{ ok: boolean; path?: string; error?: string }>('explorer.extractZip', entry.path)
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      if (res.ok) {
        setReloadTick((v) => v + 1)
        if ('path' in res && res.path) dispatch({ type: 'select-entry', path: res.path })
        showToast(l('已解压缩', 'Extracted'))
      } else {
        showToast(res.error ?? l('解压失败', 'Extraction failed'))
      }
    },
    [rpc, dispatch, showToast, l]
  )

  const handleProperties = useCallback(
    async (targetPath: string) => {
      const res = await rpc
        .invoke<{ ok: boolean; error?: string }>('explorer.showProperties', targetPath)
        .catch(() => null)
      if (res && !res.ok) {
        showToast(res.error ?? l('无法打开属性对话框', 'Cannot open Properties'))
      }
    },
    [rpc, showToast, l]
  )

  const handleShowNativeMenu = useCallback(
    async (target: ExplorerContextTarget, screenX: number, screenY: number) => {
      const targetPath = target.kind === 'entry' ? target.entry.path : target.dirPath
      const res = await rpc
        .invoke<{ ok: boolean; invoked: boolean; error?: string }>(
          'explorer.showNativeContextMenu',
          {
            kind: target.kind,
            path: targetPath,
            screenX,
            screenY,
          }
        )
        .catch(() => null)
      if (!res) return
      if (!res.ok) {
        showToast(res.error ?? l('原生菜单不可用', 'Native context menu unavailable'))
        return
      }
      if (res.invoked) {
        setReloadTick((v) => v + 1)
        void refreshClipboard()
      }
    },
    [rpc, refreshClipboard, showToast, l]
  )

  const submitPrompt = useCallback(async () => {
    if (!promptMode || !activePage) return
    if (promptMode.kind === 'mkdir') {
      const name = promptMode.value.trim()
      if (!name) return
      const res = await rpc.invoke<{ ok: boolean; path?: string; error?: string }>(
        'explorer.mkdir',
        promptMode.dirPath,
        name
      )
      if (res.ok && res.path) {
        setPromptMode(null)
        setReloadTick((v) => v + 1)
        if (toFsPathKey(promptMode.dirPath) === toFsPathKey(activePage.currentPath)) {
          dispatch({ type: 'select-entry', path: res.path })
        }
        showToast(l('已创建文件夹', 'Folder created'))
      } else {
        showToast(res.error ?? l('创建失败', 'Create failed'))
      }
      return
    }
    if (promptMode.kind === 'mkfile') {
      const name = promptMode.value.trim()
      if (!name) return
      const res = await rpc.invoke<{ ok: boolean; path?: string; error?: string }>(
        'explorer.createFile',
        promptMode.dirPath,
        name
      )
      if (res.ok && res.path) {
        setPromptMode(null)
        setReloadTick((v) => v + 1)
        if (toFsPathKey(promptMode.dirPath) === toFsPathKey(activePage.currentPath)) {
          dispatch({ type: 'select-entry', path: res.path })
        }
        showToast(l('已创建文件', 'File created'))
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
        const targetNorm = normalizeFsPath(promptMode.target.path)
        const curNorm = normalizeFsPath(activePage.currentPath)
        const targetKey = toFsPathKey(targetNorm)
        const curKey = toFsPathKey(curNorm)
        const sep = targetKey.endsWith('\\') || targetKey.endsWith('/') ? '' : isWindowsStylePath(targetNorm) ? '\\' : '/'
        if (curKey === targetKey) {
          dispatch({ type: 'navigate-dir', dirPath: res.path, focusPane: 'current' })
        } else if (targetKey && curKey.startsWith(`${targetKey}${sep}`)) {
          const suffix = curNorm.slice(targetNorm.length)
          const nextDir = normalizeFsPath(`${res.path}${suffix}`)
          dispatch({ type: 'navigate-dir', dirPath: nextDir, focusPane: 'current' })
        } else {
          const parentOfTarget = getParentDirPath(targetNorm)
          if (parentOfTarget && toFsPathKey(parentOfTarget) === curKey) {
            dispatch({ type: 'select-entry', path: res.path })
          }
        }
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
        const targetNorm = normalizeFsPath(promptMode.target.path)
        const targetKey = toFsPathKey(targetNorm)
        const curKey = toFsPathKey(activePage.currentPath)
        const sep = targetKey.endsWith('\\') || targetKey.endsWith('/') ? '' : isWindowsStylePath(targetNorm) ? '\\' : '/'
        if (targetKey && (curKey === targetKey || curKey.startsWith(`${targetKey}${sep}`))) {
          const parentDir = getParentDirPath(targetNorm)
          if (parentDir) {
            dispatch({ type: 'navigate-dir', dirPath: parentDir, focusPane: 'current' })
          }
        }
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
        if (e.isComposing || e.keyCode === 229) return
        if (contextMenu) {
          e.preventDefault()
          setContextMenu(null)
          return
        }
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
        e.preventDefault()
        closeExplorer()
        return
      }

      const getKeyboardMenuAnchor = () => {
        const selector =
          activePage.focusPane === 'tree'
            ? '.sa-explorer-tree-item[data-selected="true"]'
            : '.sa-explorer-row[data-selected="true"]'
        const el =
          document.querySelector<HTMLElement>(selector) ??
          document.querySelector<HTMLElement>('.sa-explorer-row[data-selected="true"]')
        if (el) {
          const rect = el.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) {
            const x = Math.round(rect.left + Math.min(48, rect.width / 2))
            const y = Math.round(rect.bottom - 4)
            return { x, y, screenX: window.screenX + x, screenY: window.screenY + y }
          }
        }
        const x = Math.round(window.innerWidth / 2)
        const y = Math.round(window.innerHeight / 2)
        return { x, y, screenX: window.screenX + x, screenY: window.screenY + y }
      }

      if (e.shiftKey && e.key === 'F10' && !promptMode && !inInput) {
        e.preventDefault()
        const target: ExplorerContextTarget = selectedEntry
          ? { kind: 'entry', entry: selectedEntry, parentDir: activePage.currentPath }
          : { kind: 'background', dirPath: activePage.currentPath }
        const anchor = getKeyboardMenuAnchor()
        if (contextMenu) setContextMenu(null)
        void handleShowNativeMenu(target, anchor.screenX, anchor.screenY)
        return
      }

      if (contextMenu) return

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
        setPromptMode({
          kind: 'mkdir',
          dirPath: activePage.currentPath,
          value: l('新建文件夹', 'New Folder'),
        })
        return
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c' && selectedEntry) {
        e.preventDefault()
        handleCopyPath(selectedEntry.path)
        return
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'x' && selectedEntry) {
        e.preventDefault()
        void handleCut(selectedEntry)
        return
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c' && selectedEntry) {
        const selText = window.getSelection()?.toString() ?? ''
        if (!selText) {
          e.preventDefault()
          void handleCopy(selectedEntry)
          return
        }
      }
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v') {
        e.preventDefault()
        void handlePaste(activePage.currentPath)
        return
      }
      if (e.altKey && e.key === 'Enter') {
        e.preventDefault()
        void handleProperties(selectedEntry?.path ?? activePage.currentPath)
        return
      }
      if (e.key === 'ContextMenu') {
        e.preventDefault()
        const target: ExplorerContextTarget = selectedEntry
          ? { kind: 'entry', entry: selectedEntry, parentDir: activePage.currentPath }
          : { kind: 'background', dirPath: activePage.currentPath }
        const anchor = getKeyboardMenuAnchor()
        setContextMenu({ target, ...anchor })
        void refreshClipboard()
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
    contextMenu,
    promptMode,
    editingPath,
    filterOpen,
    previewZoomed,
    visibleEntries,
    selectedEntry,
    dispatch,
    handleOpenFile,
    handleCopyPath,
    handleCut,
    handleCopy,
    handlePaste,
    refreshClipboard,
    handleProperties,
    handleShowNativeMenu,
    handleSendToAgent,
    submitPrompt,
    closeExplorer,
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

  if (deferUntilInitialized && !initialized) {
    return null
  }

  return (
    <div className="sa-explorer-root fixed inset-0 overflow-hidden select-none">
      {/* 透明空白点击关闭层（不绘制背景蒙版，避免透明窗口开关闪烁） */}
      <div
        className="fixed inset-0"
        onClick={() => {
          if (contextMenu) {
            setContextMenu(null)
            return
          }
          closeExplorer()
        }}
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
                    onClick={() =>
                      setPromptMode({
                        kind: 'mkdir',
                        dirPath: page.currentPath,
                        value: l('新建文件夹', 'New Folder'),
                      })
                    }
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
                    title={l('关闭文件牌堆 (Esc / Win+E)', 'Close file deck (Esc / Win+E)')}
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
                            : promptMode.kind === 'mkfile'
                              ? l('新建文件：', 'New file: ')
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
                          onPathContextMenu={(e, dirPath) =>
                            openContextMenu(e, { kind: 'background', dirPath })
                          }
                        />

                        {/* 左栏：上一级目录（磁盘根目录不显示空占位栏） */}
                        {hasParentDir && (
                          <MillerColumn
                            dirKey={parentListing?.path ?? '__parent_loading__'}
                            entries={parentListing ? visibleParentEntries : []}
                            loading={!parentListing}
                            selectedPath={page.currentPath}
                            dimmed
                            cutPathKeys={cutPathKeys}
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
                            onEntryContextMenu={(e, entry) => {
                              const pDir = getParentDirPath(page.currentPath)
                              if (pDir) openContextMenu(e, { kind: 'entry', entry, parentDir: pDir })
                            }}
                            onBackgroundContextMenu={(e) => {
                              const pDir = getParentDirPath(page.currentPath)
                              if (pDir) openContextMenu(e, { kind: 'background', dirPath: pDir })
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
                          cutPathKeys={cutPathKeys}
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
                          onEntryContextMenu={(e, entry) => {
                            dispatch({ type: 'select-entry', path: entry.path })
                            openContextMenu(e, { kind: 'entry', entry, parentDir: page.currentPath })
                          }}
                          onBackgroundContextMenu={(e) =>
                            openContextMenu(e, { kind: 'background', dirPath: page.currentPath })
                          }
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
                    cutPathKeys={cutPathKeys}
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
                    onEntryContextMenu={(e, entry) =>
                      selectedEntry?.isDir &&
                      openContextMenu(e, { kind: 'entry', entry, parentDir: selectedEntry.path })
                    }
                    onBackgroundContextMenu={(e) =>
                      selectedEntry?.isDir &&
                      openContextMenu(e, { kind: 'background', dirPath: selectedEntry.path })
                    }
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
                {l('Win+←/→ 翻页 · Win+↑ 放大 · Esc / Win+E 关闭', 'Win+←/→ Page · Win+↑ Expand · Esc / Win+E Close')}
              </span>
            </div>
          </div>
        )}
      </div>

      {contextMenu && activePage && (
        <ExplorerContextMenu
          target={contextMenu.target}
          x={contextMenu.x}
          y={contextMenu.y}
          screenX={contextMenu.screenX}
          screenY={contextMenu.screenY}
          canPaste={clipboardState.effect !== 'none' && clipboardState.paths.length > 0}
          sortBy={activePage.sortBy}
          sortDir={activePage.sortDir}
          showHidden={activePage.showHidden}
          onClose={() => setContextMenu(null)}
          onOpen={(entry) => {
            if (entry.isDir) {
              dispatch({ type: 'navigate-dir', dirPath: entry.path, focusPane: 'current' })
            } else {
              handleOpenFile(entry.path)
            }
          }}
          onOpenInNewTab={(dirPath) => dispatch({ type: 'add-page', initialPath: dirPath })}
          onOpenWith={(entry) => void handleOpenWith(entry)}
          onOpenInTerminal={(dirPath) => void handleOpenInTerminal(dirPath)}
          onReveal={handleReveal}
          onCut={(entry) => void handleCut(entry)}
          onCopy={(entry) => void handleCopy(entry)}
          onCopyPath={handleCopyPath}
          onPaste={(dirPath) => void handlePaste(dirPath)}
          onRename={(entry) =>
            setPromptMode({ kind: 'rename', target: entry, value: entry.name })
          }
          onDelete={(entry) => setPromptMode({ kind: 'trash', target: entry })}
          onCompress={(entry) => void handleCompress(entry)}
          onExtract={(entry) => void handleExtract(entry)}
          onProperties={(targetPath) => void handleProperties(targetPath)}
          onShowNativeMenu={(target, sx, sy) => void handleShowNativeMenu(target, sx, sy)}
          onSort={(sortBy, sortDir) => dispatch({ type: 'set-sort', sortBy, sortDir })}
          onToggleHidden={() => {
            dispatch({ type: 'toggle-hidden' })
            void rpc
              .invoke('explorer.updateConfig', { showHidden: !activePage.showHidden })
              .catch(() => undefined)
          }}
          onRefresh={() => setReloadTick((v) => v + 1)}
          onNewFolder={(dirPath) =>
            setPromptMode({
              kind: 'mkdir',
              dirPath,
              value: l('新建文件夹', 'New Folder'),
            })
          }
          onNewTextFile={(dirPath) =>
            setPromptMode({
              kind: 'mkfile',
              dirPath,
              value: l('新建文本文档.txt', 'New Text Document.txt'),
            })
          }
          onSendToAgent={handleSendToAgent}
        />
      )}
    </div>
  )
}
