import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  Folder,
  HardDrive,
  Home,
  Image as ImageIcon,
  Monitor,
  Network,
  Disc,
  Usb,
} from 'lucide-react'
import {
  formatFileSize,
  getPathBreadcrumbs,
  normalizeFsPath,
  toFsPathKey,
  type ExplorerDirListing,
  type ExplorerDriveInfo,
  type ExplorerQuickPlace,
} from '@superagent/shared'

export interface DriveTreeNode {
  key: string
  path: string
  label: string
  depth: number
  kind: 'quick' | 'drive' | 'folder'
  drive?: ExplorerDriveInfo
  quickPlace?: ExplorerQuickPlace
  parentKey?: string
}

export interface DriveTreePaneProps {
  quickPlaces: ExplorerQuickPlace[]
  drives: ExplorerDriveInfo[]
  activePath: string
  focused: boolean
  width: number
  showHidden?: boolean
  reloadTick?: number
  listDirs: (dirPath: string, opts?: { bypassCache?: boolean }) => Promise<ExplorerDirListing>
  onFocusPane: () => void
  onSelectPath: (dirPath: string, moveFocusToCurrent: boolean) => void
  onResizeWidth: (nextWidth: number) => void
  onResizeCommit?: (finalWidth: number) => void
}

function driveIcon(drive: ExplorerDriveInfo) {
  if (drive.driveType === 'removable') return Usb
  if (drive.driveType === 'network') return Network
  if (drive.driveType === 'cdrom') return Disc
  return HardDrive
}

function quickIcon(kind: ExplorerQuickPlace['iconKind']) {
  if (kind === 'desktop') return Monitor
  if (kind === 'downloads') return Download
  if (kind === 'documents') return FileText
  if (kind === 'pictures') return ImageIcon
  return Home
}

export const DriveTreePane: React.FC<DriveTreePaneProps> = ({
  quickPlaces,
  drives,
  activePath,
  focused,
  width,
  showHidden = false,
  reloadTick = 0,
  listDirs,
  onFocusPane,
  onSelectPath,
  onResizeWidth,
  onResizeCommit,
}) => {
  const [expanded, setExpanded] = useState<Record<string, string>>({})
  const [childrenByPath, setChildrenByPath] = useState<
    Record<string, Array<{ name: string; path: string }>>
  >({})
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(() => new Set())
  const [cursorKey, setCursorKey] = useState<string | null>(null)
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const dragStartRef = useRef<{ x: number; w: number; latestW: number } | null>(null)
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const childrenRef = useRef(childrenByPath)
  childrenRef.current = childrenByPath
  const lastTreePathKeyRef = useRef<string | null>(null)
  const prevFocusedRef = useRef(focused)
  const mountRefreshSkippedRef = useRef(false)
  const loadSeqRef = useRef(0)

  const loadFolderChildren = useCallback(
    async (dirPath: string, opts?: { seqSnapshot?: number; bypassCache?: boolean }) => {
      const norm = normalizeFsPath(dirPath)
      const key = toFsPathKey(norm)
      if (!norm || !key) return
      const mySeq = opts?.seqSnapshot ?? loadSeqRef.current
      setLoadingPaths((prev) => {
        if (prev.has(key)) return prev
        const next = new Set(prev)
        next.add(key)
        return next
      })
      try {
        const res = await listDirs(norm, opts?.bypassCache ? { bypassCache: true } : undefined)
        if (mySeq !== loadSeqRef.current) return
        const dirs = res.entries
          .filter((e) => e.isDir)
          .map((e) => ({ name: e.name, path: e.path }))
        setChildrenByPath((prev) => ({ ...prev, [key]: dirs }))
      } finally {
        setLoadingPaths((prev) => {
          if (!prev.has(key)) return prev
          const next = new Set(prev)
          next.delete(key)
          return next
        })
      }
    },
    [listDirs]
  )

  // showHidden 或 reloadTick 变更时清空树缓存并刷新已展开节点（跳过首次挂载）
  useEffect(() => {
    if (!mountRefreshSkippedRef.current) {
      mountRefreshSkippedRef.current = true
      return
    }
    const seq = ++loadSeqRef.current
    setChildrenByPath({})
    const openPaths = Object.values(expandedRef.current)
    for (const p of openPaths) {
      void loadFolderChildren(p, { seqSnapshot: seq, bypassCache: true })
    }
  }, [showHidden, reloadTick, loadFolderChildren])

  // 根据当前三栏路径自动展开所属磁盘的祖先链（纯 state 更新 + 外部发起 IPC，兼容 StrictMode）
  useEffect(() => {
    const normActive = normalizeFsPath(activePath)
    if (!normActive || drives.length === 0) return
    const crumbs = getPathBreadcrumbs(normActive)
    if (crumbs.length === 0) return
    const rootKey = toFsPathKey(crumbs[0].path)
    if (!drives.some((d) => toFsPathKey(d.rootPath) === rootKey)) {
      return
    }
    const toExpand = crumbs.slice(0, -1).map((c) => {
      const p = normalizeFsPath(c.path)
      return { key: toFsPathKey(p), path: p }
    })
    const curExpanded = expandedRef.current
    const missingExpand = toExpand.filter((item) => item.key && !(item.key in curExpanded))
    if (missingExpand.length > 0) {
      setExpanded((prev) => {
        let changed = false
        const next = { ...prev }
        for (const item of missingExpand) {
          if (!(item.key in next)) {
            next[item.key] = item.path
            changed = true
          }
        }
        return changed ? next : prev
      })
    }
    for (const item of toExpand) {
      if (item.key && !(item.key in childrenRef.current)) {
        void loadFolderChildren(item.path)
      }
    }
  }, [activePath, drives, loadFolderChildren])

  // 失去焦点或外部路径跳转时清除陈旧树光标，避免切回树时跳回旧磁盘
  useEffect(() => {
    const normKey = toFsPathKey(activePath)
    const wasFocused = prevFocusedRef.current
    prevFocusedRef.current = focused
    if (wasFocused && !focused) {
      setCursorKey(null)
      lastTreePathKeyRef.current = null
      return
    }
    if (lastTreePathKeyRef.current && normKey !== lastTreePathKeyRef.current) {
      setCursorKey(null)
      lastTreePathKeyRef.current = null
    }
  }, [activePath, focused])

  const flatNodes = useMemo<DriveTreeNode[]>(() => {
    const out: DriveTreeNode[] = []
    for (const qp of quickPlaces) {
      out.push({
        key: `quick:${qp.id}`,
        path: normalizeFsPath(qp.path),
        label: qp.label,
        depth: 0,
        kind: 'quick',
        quickPlace: qp,
      })
    }

    const pushFolderChildren = (parentKeyId: string, parentNodeKey: string, depth: number) => {
      if (!(parentKeyId in expanded) || depth > 12) return
      const kids = childrenByPath[parentKeyId] ?? []
      for (const child of kids) {
        const childPathKey = toFsPathKey(child.path)
        const key = `dir:${childPathKey}`
        out.push({
          key,
          path: child.path,
          label: child.name,
          depth,
          kind: 'folder',
          parentKey: parentNodeKey,
        })
        pushFolderChildren(childPathKey, key, depth + 1)
      }
    }

    for (const d of drives) {
      const root = normalizeFsPath(d.rootPath)
      const rootKey = toFsPathKey(root)
      const key = `drive:${rootKey}`
      out.push({
        key,
        path: root,
        label: d.displayName,
        depth: 0,
        kind: 'drive',
        drive: d,
      })
      pushFolderChildren(rootKey, key, 1)
    }
    return out
  }, [quickPlaces, drives, expanded, childrenByPath])

  // 默认高亮与当前路径匹配的节点
  const activeKey = useMemo(() => {
    if (cursorKey && flatNodes.some((n) => n.key === cursorKey)) return cursorKey
    const normActiveKey = toFsPathKey(activePath)
    const matchDir = flatNodes.find(
      (n) => n.kind !== 'quick' && toFsPathKey(n.path) === normActiveKey
    )
    if (matchDir) return matchDir.key
    const matchAny = flatNodes.find((n) => toFsPathKey(n.path) === normActiveKey)
    return matchAny?.key ?? flatNodes[0]?.key ?? null
  }, [cursorKey, flatNodes, activePath])

  useEffect(() => {
    if (!focused || !activeKey) return
    itemRefs.current.get(activeKey)?.scrollIntoView({ block: 'nearest' })
  }, [focused, activeKey])

  const toggleExpand = useCallback(
    (dirPath: string) => {
      const norm = normalizeFsPath(dirPath)
      const key = toFsPathKey(norm)
      if (!key) return
      const isOpen = key in expandedRef.current
      if (isOpen) {
        setExpanded((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      } else {
        setExpanded((prev) => (key in prev ? prev : { ...prev, [key]: norm }))
        if (!(key in childrenRef.current)) {
          void loadFolderChildren(norm)
        }
      }
    },
    [loadFolderChildren]
  )

  useEffect(() => {
    if (!focused) return
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (flatNodes.length === 0) return

      const curIdx = Math.max(0, flatNodes.findIndex((n) => n.key === activeKey))
      const curNode = flatNodes[curIdx]

      if (e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopPropagation()
        const next = flatNodes[Math.min(flatNodes.length - 1, curIdx + 1)]
        if (next) {
          lastTreePathKeyRef.current = toFsPathKey(next.path)
          setCursorKey(next.key)
          onSelectPath(next.path, false)
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        e.stopPropagation()
        const next = flatNodes[Math.max(0, curIdx - 1)]
        if (next) {
          lastTreePathKeyRef.current = toFsPathKey(next.path)
          setCursorKey(next.key)
          onSelectPath(next.path, false)
        }
      } else if (e.key === 'ArrowRight' && curNode) {
        e.preventDefault()
        e.stopPropagation()
        if (curNode.kind === 'quick') {
          lastTreePathKeyRef.current = toFsPathKey(curNode.path)
          onSelectPath(curNode.path, true)
          return
        }
        if (!(toFsPathKey(curNode.path) in expandedRef.current)) {
          toggleExpand(curNode.path)
        } else {
          lastTreePathKeyRef.current = toFsPathKey(curNode.path)
          onSelectPath(curNode.path, true)
        }
      } else if (e.key === 'ArrowLeft' && curNode) {
        e.preventDefault()
        e.stopPropagation()
        if (curNode.kind !== 'quick' && toFsPathKey(curNode.path) in expandedRef.current) {
          toggleExpand(curNode.path)
        } else if (curNode.parentKey) {
          const parentNode = flatNodes.find((n) => n.key === curNode.parentKey)
          if (parentNode) {
            lastTreePathKeyRef.current = toFsPathKey(parentNode.path)
            setCursorKey(parentNode.key)
            onSelectPath(parentNode.path, false)
          }
        }
      } else if (e.key === 'Enter' && curNode) {
        e.preventDefault()
        e.stopPropagation()
        lastTreePathKeyRef.current = toFsPathKey(curNode.path)
        onSelectPath(curNode.path, true)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [focused, flatNodes, activeKey, toggleExpand, onSelectPath])

  const beginResize = (e: React.PointerEvent) => {
    e.preventDefault()
    dragStartRef.current = { x: e.clientX, w: width, latestW: width }
    const onMove = (ev: PointerEvent) => {
      if (!dragStartRef.current) return
      const next = Math.max(
        156,
        Math.min(340, dragStartRef.current.w + (ev.clientX - dragStartRef.current.x))
      )
      dragStartRef.current.latestW = next
      onResizeWidth(next)
    }
    const onUp = () => {
      const start = dragStartRef.current
      dragStartRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      if (start && start.latestW !== start.w) {
        onResizeCommit?.(start.latestW)
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const quickNodes = flatNodes.filter((n) => n.kind === 'quick')
  const driveNodes = flatNodes.filter((n) => n.kind !== 'quick')
  const normActiveKey = toFsPathKey(activePath)

  return (
    <aside
      onMouseDown={onFocusPane}
      data-focused={focused}
      className="sa-parchment-pane-bar sa-parchment-fold-r relative shrink-0 flex flex-col min-h-0 select-none"
      style={{ width, background: 'var(--p-spine)' }}
    >
      <div className="flex-1 min-h-0 overflow-y-auto sa-parchment-scroll py-2 px-1.5 flex flex-col gap-0.5">
        {quickNodes.length > 0 && (
          <>
            <div
              className="px-2 pb-1 text-[10.5px] font-semibold tracking-wider"
              style={{ color: 'var(--p-ink-muted)' }}
            >
              快捷位置
            </div>
            {quickNodes.map((node) => {
              const Icon = quickIcon(node.quickPlace!.iconKind)
              const isSelected = focused && activeKey === node.key
              const isCurrent = toFsPathKey(node.path) === normActiveKey
              return (
                <button
                  key={node.key}
                  ref={(el) => {
                    if (el) itemRefs.current.set(node.key, el)
                    else itemRefs.current.delete(node.key)
                  }}
                  type="button"
                  onClick={() => {
                    lastTreePathKeyRef.current = toFsPathKey(node.path)
                    setCursorKey(node.key)
                    onFocusPane()
                    onSelectPath(node.path, false)
                  }}
                  onDoubleClick={() => onSelectPath(node.path, true)}
                  className="w-full h-[28px] px-2 rounded-md flex items-center gap-2 text-left text-[12.5px] cursor-pointer transition-colors"
                  style={{
                    background: isSelected
                      ? 'var(--p-select)'
                      : isCurrent
                        ? 'var(--p-select-inactive)'
                        : 'transparent',
                    borderLeft: isSelected
                      ? '3px solid var(--p-accent)'
                      : '3px solid transparent',
                    color: isSelected || isCurrent ? 'var(--p-ink)' : 'var(--p-ink)',
                  }}
                >
                  <Icon
                    size={14}
                    style={{ color: isCurrent || isSelected ? 'var(--p-accent)' : 'var(--p-ink-muted)' }}
                    className="shrink-0"
                  />
                  <span className="truncate">{node.label}</span>
                </button>
              )
            })}
            <div className="my-2 mx-2 h-px" style={{ background: 'var(--p-border)' }} />
          </>
        )}

        <div
          className="px-2 pb-1 text-[10.5px] font-semibold tracking-wider"
          style={{ color: 'var(--p-ink-muted)' }}
        >
          本地磁盘
        </div>

        {driveNodes.map((node) => {
          const nodePathKey = toFsPathKey(node.path)
          const isOpen = nodePathKey in expanded
          const isLoading = loadingPaths.has(nodePathKey)
          const isSelected = focused && activeKey === node.key
          const isCurrent = nodePathKey === normActiveKey
          const Icon = node.kind === 'drive' && node.drive ? driveIcon(node.drive) : Folder
          const usedPct =
            node.drive &&
            node.drive.totalBytes &&
            node.drive.totalBytes > 0 &&
            node.drive.freeBytes !== undefined
              ? Math.max(
                  0,
                  Math.min(100, Math.round(((node.drive.totalBytes - node.drive.freeBytes) / node.drive.totalBytes) * 100))
                )
              : null

          return (
            <div key={node.key} className="flex flex-col">
              <button
                ref={(el) => {
                  if (el) itemRefs.current.set(node.key, el)
                  else itemRefs.current.delete(node.key)
                }}
                type="button"
                onClick={() => {
                  lastTreePathKeyRef.current = nodePathKey
                  setCursorKey(node.key)
                  onFocusPane()
                  onSelectPath(node.path, false)
                }}
                onDoubleClick={() => {
                  toggleExpand(node.path)
                  onSelectPath(node.path, true)
                }}
                className="w-full min-h-[28px] pr-2 rounded-md flex items-center gap-1 text-left text-[12px] cursor-pointer transition-colors"
                style={{
                  paddingLeft: `${4 + node.depth * 12}px`,
                  background: isSelected
                    ? 'var(--p-select)'
                    : isCurrent
                      ? 'var(--p-select-inactive)'
                      : 'transparent',
                  borderLeft: isSelected ? '3px solid var(--p-accent)' : '3px solid transparent',
                }}
                title={node.path}
              >
                <span
                  role="button"
                  tabIndex={-1}
                  onClick={(e) => {
                    e.stopPropagation()
                    setCursorKey(node.key)
                    toggleExpand(node.path)
                  }}
                  className="w-4 h-4 flex items-center justify-center rounded shrink-0 opacity-70 hover:opacity-100"
                  aria-label={isOpen ? '折叠' : '展开'}
                >
                  {isLoading ? (
                    <span className="w-2 h-2 rounded-full border border-current border-t-transparent animate-spin" />
                  ) : isOpen ? (
                    <ChevronDown size={12} />
                  ) : (
                    <ChevronRight size={12} />
                  )}
                </span>
                <Icon
                  size={13.5}
                  className="shrink-0"
                  style={{ color: isCurrent || isSelected ? 'var(--p-accent)' : 'var(--p-ink-muted)' }}
                />
                <span className="truncate flex-1 ml-0.5">{node.label}</span>
              </button>

              {node.kind === 'drive' && node.drive && usedPct !== null && (
                <div className="pl-7 pr-2.5 pb-1.5 -mt-0.5 flex flex-col gap-0.5 pointer-events-none">
                  <div
                    className="h-1 w-full rounded-full overflow-hidden"
                    style={{ background: 'rgba(122, 98, 66, 0.16)' }}
                  >
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${usedPct}%`,
                        background: usedPct > 88 ? 'var(--p-danger)' : 'var(--p-accent)',
                        opacity: 0.78,
                      }}
                    />
                  </div>
                  <div className="text-[10px] tabular-nums flex justify-between" style={{ color: 'var(--p-ink-faint)' }}>
                    <span>{node.drive.fileSystem ?? ''}</span>
                    <span>可用 {formatFileSize(node.drive.freeBytes ?? 0)}</span>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* 拖拽调宽手柄 */}
      <div
        onPointerDown={beginResize}
        className="absolute top-0 right-0 bottom-0 w-1.5 cursor-col-resize hover:bg-[rgba(166,93,50,0.22)] transition-colors"
        title="拖拽调整目录树宽度"
      />
    </aside>
  )
}
