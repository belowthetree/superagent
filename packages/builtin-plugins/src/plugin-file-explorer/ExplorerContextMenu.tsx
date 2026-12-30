import React, { useEffect, useRef, useState } from 'react'
import {
  AppWindow,
  Archive,
  ArrowUpDown,
  Bot,
  Check,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Eye,
  FileArchive,
  FilePlus2,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Info,
  Link2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Scissors,
  Terminal,
  Trash2,
} from 'lucide-react'
import type { ExplorerEntry, ExplorerSortBy, ExplorerSortDir } from '@superagent/shared'
import { useI18n } from '../i18n'

export type ExplorerContextTarget =
  | { kind: 'entry'; entry: ExplorerEntry; parentDir: string }
  | { kind: 'background'; dirPath: string }

export interface ExplorerContextMenuProps {
  target: ExplorerContextTarget
  x: number
  y: number
  screenX: number
  screenY: number
  canPaste: boolean
  sortBy: ExplorerSortBy
  sortDir: ExplorerSortDir
  showHidden: boolean
  onClose: () => void
  onOpen: (entry: ExplorerEntry) => void
  onOpenInNewTab: (dirPath: string) => void
  onOpenWith: (entry: ExplorerEntry) => void
  onOpenInTerminal: (dirPath: string) => void
  onReveal: (targetPath: string) => void
  onCut: (entry: ExplorerEntry) => void
  onCopy: (entry: ExplorerEntry) => void
  onCopyPath: (targetPath: string) => void
  onPaste: (dirPath: string) => void
  onRename: (entry: ExplorerEntry) => void
  onDelete: (entry: ExplorerEntry) => void
  onCompress: (entry: ExplorerEntry) => void
  onExtract: (entry: ExplorerEntry) => void
  onProperties: (targetPath: string) => void
  onShowNativeMenu: (target: ExplorerContextTarget, screenX: number, screenY: number) => void
  onSort: (sortBy: ExplorerSortBy, sortDir?: ExplorerSortDir) => void
  onToggleHidden: () => void
  onRefresh: () => void
  onNewFolder: (dirPath: string) => void
  onNewTextFile: (dirPath: string) => void
  onSendToAgent: (targetPath: string) => void
}

interface MenuItemProps {
  icon?: React.ReactNode
  label: string
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  checked?: boolean
  hasSubmenu?: boolean
  onClick?: () => void
  onMouseEnter?: () => void
  children?: React.ReactNode
}

const MenuItem: React.FC<MenuItemProps> = ({
  icon,
  label,
  shortcut,
  danger = false,
  disabled = false,
  checked = false,
  hasSubmenu = false,
  onClick,
  onMouseEnter,
  children,
}) => (
  <div className="relative" onMouseEnter={onMouseEnter}>
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      data-danger={danger}
      className="sa-explorer-ctx-item"
      onClick={(e) => {
        e.stopPropagation()
        if (!disabled) onClick?.()
      }}
    >
      <span className="sa-explorer-ctx-icon">
        {checked ? <Check size={13} /> : icon}
      </span>
      <span className="sa-explorer-ctx-label">{label}</span>
      {shortcut && <span className="sa-explorer-ctx-shortcut">{shortcut}</span>}
      {hasSubmenu && (
        <ChevronRight size={12} style={{ color: 'var(--desk-text-secondary)', flex: 'none' }} />
      )}
    </button>
    {children}
  </div>
)

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? React.useLayoutEffect : useEffect

export const ExplorerContextMenu: React.FC<ExplorerContextMenuProps> = ({
  target,
  x,
  y,
  screenX,
  screenY,
  canPaste,
  sortBy,
  sortDir,
  showHidden,
  onClose,
  onOpen,
  onOpenInNewTab,
  onOpenWith,
  onOpenInTerminal,
  onReveal,
  onCut,
  onCopy,
  onCopyPath,
  onPaste,
  onRename,
  onDelete,
  onCompress,
  onExtract,
  onProperties,
  onShowNativeMenu,
  onSort,
  onToggleHidden,
  onRefresh,
  onNewFolder,
  onNewTextFile,
  onSendToAgent,
}) => {
  const { l } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  const [openSubmenu, setOpenSubmenu] = useState<'sort' | 'new' | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y })

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const flipLeft = pos.left + 250 + 190 > vw

  useIsomorphicLayoutEffect(() => {
    setOpenSubmenu(null)
    const el = menuRef.current
    if (!el || typeof window === 'undefined') {
      setPos({ left: x, top: y })
      return
    }
    const rect = el.getBoundingClientRect()
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8)
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8)
    setPos({
      left: Math.max(8, Math.min(x, maxLeft)),
      top: Math.max(8, Math.min(y, maxTop)),
    })
  }, [x, y, target])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const getItems = () =>
      Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? []
      )
    const initialItems = getItems()
    if (initialItems.length > 0) {
      initialItems[0].focus({ preventScroll: true })
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key !== 'ArrowDown' &&
        e.key !== 'ArrowUp' &&
        e.key !== 'Home' &&
        e.key !== 'End'
      ) {
        return
      }
      const items = getItems()
      if (items.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      const activeIdx = items.indexOf(document.activeElement as HTMLButtonElement)
      let nextIdx = 0
      if (e.key === 'Home') {
        nextIdx = 0
      } else if (e.key === 'End') {
        nextIdx = items.length - 1
      } else if (e.key === 'ArrowDown') {
        nextIdx = activeIdx < 0 ? 0 : (activeIdx + 1) % items.length
      } else {
        nextIdx = activeIdx < 0 ? items.length - 1 : (activeIdx - 1 + items.length) % items.length
      }
      items[nextIdx].focus({ preventScroll: true })
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [target])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => window.removeEventListener('pointerdown', onPointerDown, true)
  }, [onClose])

  const runAndClose = (fn: () => void) => {
    onClose()
    fn()
  }

  const entry = target.kind === 'entry' ? target.entry : null
  const bgDir = target.kind === 'background' ? target.dirPath : ''
  const isZip = Boolean(entry && !entry.isDir && entry.ext.toLowerCase() === '.zip')
  const menuPath = entry ? entry.path : bgDir

  return (
    <div
      ref={menuRef}
      role="menu"
      className="desk-popover sa-explorer-ctx-menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onMouseLeave={() => setOpenSubmenu(null)}
    >
      {entry ? (
        <>
          <MenuItem
            icon={<FolderOpen size={13.5} />}
            label={l('打开', 'Open')}
            shortcut="Enter"
            onClick={() => runAndClose(() => onOpen(entry))}
          />
          {entry.isDir ? (
            <MenuItem
              icon={<FolderInput size={13.5} />}
              label={l('在新标签页中打开', 'Open in new tab')}
              shortcut="Ctrl+T"
              onClick={() => runAndClose(() => onOpenInNewTab(entry.path))}
            />
          ) : (
            <MenuItem
              icon={<AppWindow size={13.5} />}
              label={l('打开方式…', 'Open with…')}
              onClick={() => runAndClose(() => onOpenWith(entry))}
            />
          )}
          {entry.isDir && (
            <MenuItem
              icon={<Terminal size={13.5} />}
              label={l('在终端中打开', 'Open in Terminal')}
              onClick={() => runAndClose(() => onOpenInTerminal(entry.path))}
            />
          )}

          <div className="sa-explorer-ctx-sep" />

          <MenuItem
            icon={<Scissors size={13.5} />}
            label={l('剪切', 'Cut')}
            shortcut="Ctrl+X"
            onClick={() => runAndClose(() => onCut(entry))}
          />
          <MenuItem
            icon={<Copy size={13.5} />}
            label={l('复制', 'Copy')}
            shortcut="Ctrl+C"
            onClick={() => runAndClose(() => onCopy(entry))}
          />
          <MenuItem
            icon={<Link2 size={13.5} />}
            label={l('复制文件地址', 'Copy as path')}
            shortcut="Ctrl+Shift+C"
            onClick={() => runAndClose(() => onCopyPath(entry.path))}
          />
          {entry.isDir && (
            <MenuItem
              icon={<ClipboardPaste size={13.5} />}
              label={l('粘贴到此处', 'Paste into folder')}
              shortcut="Ctrl+V"
              disabled={!canPaste}
              onClick={() => runAndClose(() => onPaste(entry.path))}
            />
          )}
          <MenuItem
            icon={<Pencil size={13.5} />}
            label={l('重命名', 'Rename')}
            shortcut="F2"
            onClick={() => runAndClose(() => onRename(entry))}
          />
          <MenuItem
            icon={<Trash2 size={13.5} />}
            label={l('删除', 'Delete')}
            shortcut="Delete"
            danger
            onClick={() => runAndClose(() => onDelete(entry))}
          />

          <div className="sa-explorer-ctx-sep" />

          <MenuItem
            icon={<Archive size={13.5} />}
            label={l('压缩为 ZIP 文件', 'Compress to ZIP file')}
            onClick={() => runAndClose(() => onCompress(entry))}
          />
          {isZip && (
            <MenuItem
              icon={<FileArchive size={13.5} />}
              label={l('全部解压缩', 'Extract All')}
              onClick={() => runAndClose(() => onExtract(entry))}
            />
          )}
          <MenuItem
            icon={<FolderOpen size={13.5} />}
            label={l('在资源管理器中显示', 'Show in File Explorer')}
            onClick={() => runAndClose(() => onReveal(entry.path))}
          />
          <MenuItem
            icon={<Bot size={13.5} />}
            label={l('发送给智体', 'Send to Agent')}
            shortcut="Ctrl+Enter"
            onClick={() => runAndClose(() => onSendToAgent(entry.path))}
          />

          <div className="sa-explorer-ctx-sep" />

          <MenuItem
            icon={<Info size={13.5} />}
            label={l('属性', 'Properties')}
            shortcut="Alt+Enter"
            onClick={() => runAndClose(() => onProperties(entry.path))}
          />
          <MenuItem
            icon={<MoreHorizontal size={13.5} />}
            label={l('显示更多选项', 'Show more options')}
            shortcut="Shift+F10"
            onClick={() => runAndClose(() => onShowNativeMenu(target, screenX, screenY))}
          />
        </>
      ) : (
        <>
          <MenuItem
            icon={<ArrowUpDown size={13.5} />}
            label={l('排序方式', 'Sort by')}
            hasSubmenu
            onMouseEnter={() => setOpenSubmenu('sort')}
            onClick={() => setOpenSubmenu((prev) => (prev === 'sort' ? null : 'sort'))}
          >
            {openSubmenu === 'sort' && (
              <div
                role="menu"
                className="desk-popover sa-explorer-ctx-submenu"
                data-flip-left={flipLeft}
              >
                <MenuItem
                  label={l('名称', 'Name')}
                  checked={sortBy === 'name'}
                  onClick={() => runAndClose(() => onSort('name'))}
                />
                <MenuItem
                  label={l('修改日期', 'Date modified')}
                  checked={sortBy === 'mtime'}
                  onClick={() => runAndClose(() => onSort('mtime'))}
                />
                <MenuItem
                  label={l('大小', 'Size')}
                  checked={sortBy === 'size'}
                  onClick={() => runAndClose(() => onSort('size'))}
                />
                <div className="sa-explorer-ctx-sep" />
                <MenuItem
                  label={l('递增', 'Ascending')}
                  checked={sortDir === 'asc'}
                  onClick={() => runAndClose(() => onSort(sortBy, 'asc'))}
                />
                <MenuItem
                  label={l('递减', 'Descending')}
                  checked={sortDir === 'desc'}
                  onClick={() => runAndClose(() => onSort(sortBy, 'desc'))}
                />
              </div>
            )}
          </MenuItem>
          <MenuItem
            icon={<RefreshCw size={13.5} />}
            label={l('刷新', 'Refresh')}
            shortcut="F5"
            onMouseEnter={() => setOpenSubmenu(null)}
            onClick={() => runAndClose(onRefresh)}
          />

          <div className="sa-explorer-ctx-sep" />

          <MenuItem
            icon={<ClipboardPaste size={13.5} />}
            label={l('粘贴', 'Paste')}
            shortcut="Ctrl+V"
            disabled={!canPaste}
            onMouseEnter={() => setOpenSubmenu(null)}
            onClick={() => runAndClose(() => onPaste(bgDir))}
          />
          <MenuItem
            icon={<Eye size={13.5} />}
            label={l('显示隐藏文件', 'Show hidden items')}
            checked={showHidden}
            onMouseEnter={() => setOpenSubmenu(null)}
            onClick={() => runAndClose(onToggleHidden)}
          />

          <div className="sa-explorer-ctx-sep" />

          <MenuItem
            icon={<Plus size={13.5} />}
            label={l('新建', 'New')}
            hasSubmenu
            onMouseEnter={() => setOpenSubmenu('new')}
            onClick={() => setOpenSubmenu((prev) => (prev === 'new' ? null : 'new'))}
          >
            {openSubmenu === 'new' && (
              <div
                role="menu"
                className="desk-popover sa-explorer-ctx-submenu"
                data-flip-left={flipLeft}
              >
                <MenuItem
                  icon={<FolderPlus size={13.5} />}
                  label={l('文件夹', 'Folder')}
                  shortcut="Ctrl+Shift+N"
                  onClick={() => runAndClose(() => onNewFolder(bgDir))}
                />
                <MenuItem
                  icon={<FilePlus2 size={13.5} />}
                  label={l('文本文档', 'Text Document')}
                  onClick={() => runAndClose(() => onNewTextFile(bgDir))}
                />
              </div>
            )}
          </MenuItem>
          <MenuItem
            icon={<Terminal size={13.5} />}
            label={l('在终端中打开', 'Open in Terminal')}
            onMouseEnter={() => setOpenSubmenu(null)}
            onClick={() => runAndClose(() => onOpenInTerminal(bgDir))}
          />
          <MenuItem
            icon={<FolderOpen size={13.5} />}
            label={l('在资源管理器中打开', 'Open in File Explorer')}
            onMouseEnter={() => setOpenSubmenu(null)}
            onClick={() => runAndClose(() => onReveal(bgDir))}
          />

          <div className="sa-explorer-ctx-sep" />

          <MenuItem
            icon={<Info size={13.5} />}
            label={l('属性', 'Properties')}
            shortcut="Alt+Enter"
            onMouseEnter={() => setOpenSubmenu(null)}
            onClick={() => runAndClose(() => onProperties(menuPath))}
          />
          <MenuItem
            icon={<MoreHorizontal size={13.5} />}
            label={l('显示更多选项', 'Show more options')}
            shortcut="Shift+F10"
            onMouseEnter={() => setOpenSubmenu(null)}
            onClick={() => runAndClose(() => onShowNativeMenu(target, screenX, screenY))}
          />
        </>
      )}
    </div>
  )
}
