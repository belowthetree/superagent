import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Disc,
  Download,
  FileText,
  HardDrive,
  Home,
  Image as ImageIcon,
  Monitor,
  Network,
  Usb,
} from 'lucide-react'
import {
  formatFileSize,
  normalizeFsPath,
  toFsPathKey,
  type ExplorerDriveInfo,
  type ExplorerQuickPlace,
} from '@superagent/shared'

export interface DriveTreeNode {
  key: string
  path: string
  label: string
  kind: 'quick' | 'drive'
  drive?: ExplorerDriveInfo
  quickPlace?: ExplorerQuickPlace
}

export interface DriveTreePaneProps {
  quickPlaces: ExplorerQuickPlace[]
  drives: ExplorerDriveInfo[]
  activePath: string
  focused: boolean
  width: number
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
  onFocusPane,
  onSelectPath,
  onResizeWidth,
  onResizeCommit,
}) => {
  const [cursorKey, setCursorKey] = useState<string | null>(null)
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const dragStartRef = useRef<{ x: number; w: number; latestW: number } | null>(null)
  const lastTreePathKeyRef = useRef<string | null>(null)
  const prevFocusedRef = useRef(focused)

  // 失去焦点或外部路径跳转时清除陈旧光标，避免切回侧栏时跳回旧磁盘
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
        kind: 'quick',
        quickPlace: qp,
      })
    }
    for (const d of drives) {
      const root = normalizeFsPath(d.rootPath)
      const rootKey = toFsPathKey(root)
      out.push({
        key: `drive:${rootKey}`,
        path: root,
        label: d.displayName,
        kind: 'drive',
        drive: d,
      })
    }
    return out
  }, [quickPlaces, drives])

  const normActiveKey = toFsPathKey(activePath)

  const exactQuickNode = useMemo(
    () => flatNodes.find((n) => n.kind === 'quick' && toFsPathKey(n.path) === normActiveKey) ?? null,
    [flatNodes, normActiveKey]
  )

  const matchedDriveNode = useMemo(() => {
    const driveList = flatNodes.filter((n) => n.kind === 'drive')
    const exact = driveList.find((n) => toFsPathKey(n.path) === normActiveKey)
    if (exact) return exact
    let best: DriveTreeNode | null = null
    let bestLen = -1
    for (const n of driveList) {
      const key = toFsPathKey(n.path)
      if (!key) continue
      const prefix = key.endsWith('\\') || key.endsWith('/') ? key : `${key}/`
      if (normActiveKey.startsWith(prefix) && key.length > bestLen) {
        best = n
        bestLen = key.length
      }
    }
    return best
  }, [flatNodes, normActiveKey])

  // 默认高亮与当前路径匹配的节点（精确磁盘匹配 > 精确快捷位置 > 所属磁盘前缀）
  const activeKey = useMemo(() => {
    if (cursorKey && flatNodes.some((n) => n.key === cursorKey)) return cursorKey
    if (matchedDriveNode && toFsPathKey(matchedDriveNode.path) === normActiveKey) {
      return matchedDriveNode.key
    }
    if (exactQuickNode) return exactQuickNode.key
    if (matchedDriveNode) return matchedDriveNode.key
    return flatNodes[0]?.key ?? null
  }, [cursorKey, flatNodes, matchedDriveNode, exactQuickNode, normActiveKey])

  useEffect(() => {
    if (!focused || !activeKey) return
    itemRefs.current.get(activeKey)?.scrollIntoView({ block: 'nearest' })
  }, [focused, activeKey])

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
      } else if ((e.key === 'ArrowRight' || e.key === 'Enter') && curNode) {
        e.preventDefault()
        e.stopPropagation()
        lastTreePathKeyRef.current = toFsPathKey(curNode.path)
        onSelectPath(curNode.path, true)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        e.stopPropagation()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [focused, flatNodes, activeKey, onSelectPath])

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
  const driveNodes = flatNodes.filter((n) => n.kind === 'drive')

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
                    color: 'var(--p-ink)',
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
          const isSelected = focused && activeKey === node.key
          const isCurrent =
            nodePathKey === normActiveKey || (!exactQuickNode && matchedDriveNode?.key === node.key)
          const Icon = node.drive ? driveIcon(node.drive) : HardDrive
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
                onDoubleClick={() => onSelectPath(node.path, true)}
                className="w-full h-[28px] px-2 rounded-md flex items-center gap-2 text-left text-[12.5px] cursor-pointer transition-colors"
                style={{
                  background: isSelected
                    ? 'var(--p-select)'
                    : isCurrent
                      ? 'var(--p-select-inactive)'
                      : 'transparent',
                  borderLeft: isSelected ? '3px solid var(--p-accent)' : '3px solid transparent',
                  color: 'var(--p-ink)',
                }}
                title={node.path}
              >
                <Icon
                  size={14}
                  className="shrink-0"
                  style={{ color: isCurrent || isSelected ? 'var(--p-accent)' : 'var(--p-ink-muted)' }}
                />
                <span className="truncate flex-1">{node.label}</span>
              </button>

              {node.drive && usedPct !== null && (
                <div className="pl-[30px] pr-2.5 pb-1.5 -mt-0.5 flex flex-col gap-0.5 pointer-events-none">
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
        title="拖拽调整侧栏宽度"
      />
    </aside>
  )
}
