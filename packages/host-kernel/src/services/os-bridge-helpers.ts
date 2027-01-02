import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  ExplorerDriveInfo,
  NativeHookConfig,
  OsAppInfo,
  OsFileInfo,
  OsWindowInfo,
  ShowDesktopScope,
  SimpleRect,
} from '@superagent/shared'
import type { TopmostBandScanResult, TopmostExternalWindowInfo } from './os-bridge-io'
import { fuzzyMatchScore } from '@superagent/shared'
import {
  GW_HWNDNEXT,
  GW_HWNDPREV,
  GWL_EXSTYLE,
  HWND_BOTTOM,
  HWND_TOP,
  SWP_NOACTIVATE,
  SWP_NOZORDER,
  WS_EX_TOPMOST,
  statfsWithTimeout,
} from './win32-constants'

export const TASKBAR_TAKEOVER_FILE = '.taskbar-takeover.json'

export interface TaskbarTakeoverJournal {
  schemaVersion: number
  prevAutoHideState: number
  autoHideChangedByUs: boolean
  taskbarHiddenByUs: boolean
  modifiedWindows: Array<{ hwnd: string; origLayered: boolean; origTransparent: boolean }>
  pid: number
  ts: number
}

export function readTaskbarTakeoverLedger(userdataDir: string): TaskbarTakeoverJournal | null {
  if (!userdataDir) return null
  const filePath = path.join(userdataDir, TASKBAR_TAKEOVER_FILE)
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<TaskbarTakeoverJournal>
    if (typeof raw !== 'object' || raw === null) return null
    return {
      schemaVersion: typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 1,
      prevAutoHideState: Number(raw.prevAutoHideState ?? 0) >>> 0,
      autoHideChangedByUs: Boolean(raw.autoHideChangedByUs),
      taskbarHiddenByUs: Boolean(raw.taskbarHiddenByUs),
      modifiedWindows: Array.isArray(raw.modifiedWindows) ? raw.modifiedWindows : [],
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
      ts: typeof raw.ts === 'number' ? raw.ts : 0,
    }
  } catch {
    return null
  }
}

export function clearTaskbarTakeoverLedger(userdataDir: string): void {
  if (!userdataDir) return
  try {
    fs.rmSync(path.join(userdataDir, TASKBAR_TAKEOVER_FILE), { force: true })
  } catch {
    // ignore
  }
}

export function planShowDesktopToggle(
  openWindows: OsWindowInfo[],
  savedHwnds: readonly string[]
): { action: 'minimize' | 'restore' | 'focus-desktop'; hwnds: string[]; prevForegroundHwnd?: string } {
  const toMinimize = openWindows.filter((w) => !w.isMinimized && !w.isSuperagent)
  if (toMinimize.length > 0) {
    return {
      action: 'minimize',
      hwnds: toMinimize.map((w) => w.hwnd),
      prevForegroundHwnd: toMinimize.find((w) => w.isForeground)?.hwnd ?? toMinimize[0].hwnd,
    }
  }
  if (savedHwnds.length > 0) {
    return {
      action: 'restore',
      hwnds: [...savedHwnds].reverse(),
    }
  }
  return { action: 'focus-desktop', hwnds: [] }
}

export function sortWindowsByMru(
  windows: OsWindowInfo[],
  mruOrder: readonly string[],
  topmostHwnds?: ReadonlySet<string>
): OsWindowInfo[] {
  const mruMap = new Map<string, number>()
  for (let i = 0; i < mruOrder.length; i++) mruMap.set(mruOrder[i], i)
  const origIdx = new Map<string, number>()
  for (let i = 0; i < windows.length; i++) origIdx.set(windows[i].hwnd, i)

  return [...windows].sort((a, b) => {
    const af = a.isForeground ? 0 : 1
    const bf = b.isForeground ? 0 : 1
    if (af !== bf) return af - bf
    const amin = a.isMinimized ? 1 : 0
    const bmin = b.isMinimized ? 1 : 0
    if (amin !== bmin) return amin - bmin
    const am = mruMap.get(a.hwnd) ?? Number.POSITIVE_INFINITY
    const bm = mruMap.get(b.hwnd) ?? Number.POSITIVE_INFINITY
    if (am !== bm) return am - bm
    if (topmostHwnds) {
      const at = topmostHwnds.has(a.hwnd) ? 1 : 0
      const bt = topmostHwnds.has(b.hwnd) ? 1 : 0
      if (at !== bt) return at - bt
    }
    return (origIdx.get(a.hwnd) ?? 0) - (origIdx.get(b.hwnd) ?? 0)
  })
}

export type DesktopFloorWin32 = {
  FindWindowW?: (cls: string | null, title: string | null) => number | bigint
  FindWindowExW?: (
    parent: number | bigint,
    after: number | bigint,
    cls: string | null,
    title: string | null
  ) => number | bigint
  GetWindow?: (hwnd: number | bigint, cmd: number) => number | bigint
  GetClassNameW?: (hwnd: number | bigint, buf: Uint16Array, maxCount: number) => number
  IsWindowVisible?: (hwnd: number | bigint) => boolean
  IsIconic?: (hwnd: number | bigint) => boolean
  GetWindowLongPtrW?: (hwnd: number | bigint, idx: number) => number | bigint
}

const SKIP_DESKTOP_ANCHOR_CLASSES = new Set([
  'WorkerW',
  'Progman',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'IME',
  'MSCTFIME UI',
  'tooltips_class32',
])

function readWin32ClassName(w32: DesktopFloorWin32, hwnd: bigint): string {
  if (!w32.GetClassNameW || hwnd === 0n) return ''
  try {
    const buf = new Uint16Array(128)
    const len = w32.GetClassNameW(hwnd, buf, buf.length)
    return len <= 0 ? '' : Buffer.from(buf.buffer, 0, len * 2).toString('utf16le')
  } catch {
    return ''
  }
}

function windowHasShellDefView(w32: DesktopFloorWin32, hwnd: bigint): boolean {
  if (!w32.FindWindowExW || hwnd === 0n) return false
  try {
    return BigInt(w32.FindWindowExW(hwnd, 0n, 'SHELLDLL_DefView', null)) !== 0n
  } catch {
    return false
  }
}

export function findDesktopFloorHwnd(
  w32: DesktopFloorWin32 | null | undefined,
  selfHwnd?: bigint,
  ownDesktopHwnds?: ReadonlySet<bigint>
): bigint {
  if (!w32?.FindWindowW || !w32?.GetWindow) return 0n
  try {
    const progman = BigInt(w32.FindWindowW('Progman', null))
    if (progman === 0n) return 0n
    let floor = progman
    let foundDefView = windowHasShellDefView(w32, progman)
    const visited = new Set<bigint>([progman])
    let cur = BigInt(w32.GetWindow(progman, GW_HWNDPREV))
    for (let i = 0; i < 32 && cur !== 0n && !visited.has(cur); i++) {
      visited.add(cur)
      const isOwn = (selfHwnd !== undefined && cur === selfHwnd) || Boolean(ownDesktopHwnds?.has(cur))
      if (!isOwn) {
        const cls = readWin32ClassName(w32, cur)
        if (cls === 'WorkerW' || cls === 'Progman') {
          const dv = windowHasShellDefView(w32, cur)
          const vis = Boolean(w32.IsWindowVisible?.(cur))
          if (dv || vis) {
            floor = cur
            if (dv) {
              foundDefView = true
              break
            }
          }
          cur = BigInt(w32.GetWindow(cur, GW_HWNDPREV))
          continue
        }
        if (foundDefView || w32.IsWindowVisible?.(cur)) break
      }
      cur = BigInt(w32.GetWindow(cur, GW_HWNDPREV))
    }
    return floor
  } catch {
    return 0n
  }
}

export function isHwndAtSafeDesktopBottom(
  w32: DesktopFloorWin32 | null | undefined,
  myHwnd: bigint,
  floorHwnd: bigint,
  ownDesktopHwnds?: ReadonlySet<bigint>
): boolean {
  if (myHwnd === 0n || floorHwnd === 0n || !w32?.GetWindow) return false
  try {
    const visited = new Set<bigint>([myHwnd])
    let cur = BigInt(w32.GetWindow(myHwnd, GW_HWNDNEXT))
    for (let i = 0; i < 64 && cur !== 0n && !visited.has(cur); i++) {
      visited.add(cur)
      if (cur === floorHwnd) return true
      if (!ownDesktopHwnds?.has(cur) && w32.IsWindowVisible?.(cur) && !w32.IsIconic?.(cur)) {
        return false
      }
      cur = BigInt(w32.GetWindow(cur, GW_HWNDNEXT))
    }
    return false
  } catch {
    return false
  }
}

export function resolveSafeDesktopBottomInsertAfter(
  w32: DesktopFloorWin32 | null | undefined,
  myHwnd: bigint,
  floorHwnd: bigint
): bigint {
  if (floorHwnd === 0n || !w32?.GetWindow) return BigInt(HWND_BOTTOM)
  try {
    const visited = new Set<bigint>([floorHwnd])
    let cur = BigInt(w32.GetWindow(floorHwnd, GW_HWNDPREV))
    for (let i = 0; i < 128 && cur !== 0n && !visited.has(cur); i++) {
      visited.add(cur)
      if (cur !== myHwnd) {
        if (w32.GetWindowLongPtrW) {
          const ex = BigInt(w32.GetWindowLongPtrW(cur, GWL_EXSTYLE))
          if ((ex & BigInt(WS_EX_TOPMOST)) !== 0n) return BigInt(HWND_TOP)
        }
        const cls = readWin32ClassName(w32, cur)
        if (!SKIP_DESKTOP_ANCHOR_CLASSES.has(cls)) return cur
      }
      cur = BigInt(w32.GetWindow(cur, GW_HWNDPREV))
    }
    return BigInt(HWND_TOP)
  } catch {
    return BigInt(HWND_TOP)
  }
}

export function clampWindowPosLParamToBottom(
  lParam: Buffer | null | undefined,
  w32:
    | ({
        koffi?: {
          decode: (addr: bigint, off: number, type: string) => number | bigint
          encode: (addr: bigint, off: number, type: string, val: number | bigint) => void
        }
        windowPosInsertAfterOffset?: number
        windowPosFlagsOffset?: number
        windowPosHwndOffset?: number
      } & DesktopFloorWin32)
    | null
    | undefined,
  options?: { preventActivate?: boolean; hwnd?: bigint; ownDesktopHwnds?: ReadonlySet<bigint> }
): boolean {
  if (!w32?.koffi || !Buffer.isBuffer(lParam) || lParam.length < 4) return false
  const insertAfterOffset = w32.windowPosInsertAfterOffset
  const flagsOffset = w32.windowPosFlagsOffset
  if (typeof insertAfterOffset !== 'number' || typeof flagsOffset !== 'number') return false
  try {
    const addr = lParam.length >= 8 ? lParam.readBigUInt64LE(0) : BigInt(lParam.readUInt32LE(0))
    if (addr === 0n) return false
    const flags = Number(w32.koffi.decode(addr, flagsOffset, 'uint32')) >>> 0
    const targetHwnd =
      options?.hwnd ??
      (typeof w32.windowPosHwndOffset === 'number'
        ? BigInt(w32.koffi.decode(addr, w32.windowPosHwndOffset, 'uintptr_t'))
        : 0n)
    let nextFlags = flags
    let mutated = false
    if ((flags & SWP_NOZORDER) === 0) {
      const floorHwnd = findDesktopFloorHwnd(w32, targetHwnd, options?.ownDesktopHwnds)
      if (
        floorHwnd !== 0n &&
        targetHwnd !== 0n &&
        isHwndAtSafeDesktopBottom(w32, targetHwnd, floorHwnd, options?.ownDesktopHwnds)
      ) {
        nextFlags = (nextFlags | SWP_NOZORDER) >>> 0
        mutated = true
      } else {
        const targetAfter =
          floorHwnd !== 0n
            ? resolveSafeDesktopBottomInsertAfter(w32, targetHwnd, floorHwnd)
            : BigInt(HWND_BOTTOM)
        const curInsertAfter = BigInt(w32.koffi.decode(addr, insertAfterOffset, 'intptr_t'))
        if (curInsertAfter !== targetAfter) {
          w32.koffi.encode(
            addr,
            insertAfterOffset,
            'intptr_t',
            targetAfter === BigInt(HWND_BOTTOM)
              ? HWND_BOTTOM
              : targetAfter === BigInt(HWND_TOP)
                ? HWND_TOP
                : BigInt.asIntN(64, targetAfter)
          )
          mutated = true
        }
      }
    }
    if (options?.preventActivate && (nextFlags & SWP_NOACTIVATE) === 0) {
      nextFlags = (nextFlags | SWP_NOACTIVATE) >>> 0
      mutated = true
    }
    if (nextFlags !== flags) w32.koffi.encode(addr, flagsOffset, 'uint32', nextFlags)
    return mutated
  } catch {
    return false
  }
}

export function isUncOrNetworkPath(p: string): boolean {
  return /^(\\\\|\/\/)/.test(p)
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function fileExistsAsync(filePath: string, timeoutMs = 250): Promise<boolean> {
  if (!filePath || isUncOrNetworkPath(filePath)) return false
  return withTimeout(
    fsp
      .access(filePath)
      .then(() => true)
      .catch(() => false),
    timeoutMs,
    false
  )
}

export function resolveSystemAppIconTarget(target: string): string | null {
  if (process.platform !== 'win32') return null
  const sysRoot = process.env.SystemRoot || 'C:\\Windows'
  const sys32 = path.join(sysRoot, 'System32')
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const lower = target.toLowerCase()
  const candidates: string[] = []
  if (lower === 'notepad.exe' || lower === 'calc.exe' || lower === 'mspaint.exe' || lower === 'control.exe') {
    candidates.push(path.join(sys32, lower))
  } else if (lower === 'taskmgr.exe') {
    candidates.push(path.join(sys32, 'Taskmgr.exe'))
  } else if (lower === 'explorer.exe') {
    candidates.push(path.join(sysRoot, 'explorer.exe'))
  } else if (lower === 'powershell.exe') {
    candidates.push(path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  } else if (lower === 'wt.exe') {
    candidates.push(path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe'), path.join(sys32, 'cmd.exe'))
  } else if (lower === 'ms-settings:') {
    candidates.push(path.join(sysRoot, 'ImmersiveControlPanel', 'SystemSettings.exe'))
  }
  return candidates.find((c) => fs.existsSync(c)) ?? null
}

async function collectShortcuts(
  dir: string,
  out: OsAppInfo[],
  seen: Set<string>,
  depth: number
): Promise<void> {
  if (depth > 3 || out.length > 260 || !fs.existsSync(dir)) return
  const items = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const item of items) {
    if (out.length > 260) return
    const full = path.join(dir, item.name)
    if (item.isDirectory()) {
      await collectShortcuts(full, out, seen, depth + 1)
    } else if (item.name.toLowerCase().endsWith('.lnk')) {
      const name = item.name.slice(0, -4)
      const key = name.toLowerCase()
      if (seen.has(key) || /uninstall|卸载|readme|help/i.test(name)) continue
      seen.add(key)
      out.push({ id: `lnk:${key}`, name, path: full, category: 'shortcut' })
    }
  }
}

export async function scanFallbackApplications(): Promise<OsAppInfo[]> {
  const apps: OsAppInfo[] = []
  if (process.platform === 'win32') {
    const builtins: Array<[string, string]> = [
      ['记事本 (Notepad)', 'notepad.exe'],
      ['计算器 (Calculator)', 'calc.exe'],
      ['终端 (Windows Terminal)', 'wt.exe'],
      ['PowerShell', 'powershell.exe'],
      ['文件资源管理器', 'explorer.exe'],
      ['画图 (Paint)', 'mspaint.exe'],
      ['任务管理器', 'taskmgr.exe'],
      ['控制面板', 'control.exe'],
      ['系统设置', 'ms-settings:'],
    ]
    for (const [name, target] of builtins) {
      apps.push({ id: `sys:${target}`, name, path: target, category: 'system' })
    }
    const startDirs = [
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    ]
    const seen = new Set<string>()
    for (const dir of startDirs) await collectShortcuts(dir, apps, seen, 0)
  } else if (process.platform === 'darwin') {
    for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      if (!fs.existsSync(dir)) continue
      const items = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const item of items) {
        if (item.name.endsWith('.app')) {
          apps.push({
            id: `mac:${item.name}`,
            name: item.name.replace(/\.app$/, ''),
            path: path.join(dir, item.name),
            category: 'app',
          })
        }
      }
    }
  }
  apps.sort((a, b) => a.name.localeCompare(b.name))
  return apps.slice(0, 300)
}

async function collectFiles(
  dir: string,
  out: OsFileInfo[],
  seenPaths: Set<string>,
  skipDirs: ReadonlySet<string>,
  depth: number,
  maxDepth: number,
  maxIndex: number
): Promise<void> {
  if (depth > maxDepth || out.length >= maxIndex || !fs.existsSync(dir)) return
  const items = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const item of items) {
    if (out.length >= maxIndex) return
    const name = item.name
    if (!name || name.startsWith('.')) continue
    if (item.isDirectory() && skipDirs.has(name.toLowerCase())) continue
    const full = path.join(dir, name)
    const norm = path.normalize(full)
    if (seenPaths.has(norm)) continue
    seenPaths.add(norm)
    const isDir = item.isDirectory()
    const ext = !isDir ? path.extname(name).toLowerCase() || undefined : undefined
    out.push({ path: full, name, dir, isDir, ext })
    if (isDir && depth < maxDepth) {
      await collectFiles(full, out, seenPaths, skipDirs, depth + 1, maxDepth, maxIndex)
    }
  }
}

export async function indexFallbackFiles(repoRoot?: string): Promise<OsFileInfo[]> {
  const MAX_INDEX = 2500
  const skipDirs = new Set([
    'node_modules',
    '.git',
    '.trajectories',
    'out',
    'dist',
    '.vite',
    '__pycache__',
    '$recycle.bin',
  ])
  const roots = Array.from(
    new Set(
      [
        repoRoot,
        path.join(os.homedir(), 'Desktop'),
        path.join(os.homedir(), 'Documents'),
        path.join(os.homedir(), 'Downloads'),
      ].filter((x): x is string => Boolean(x))
    )
  )
  const indexed: OsFileInfo[] = []
  const seenPaths = new Set<string>()
  const perRootCap = Math.max(400, Math.ceil(MAX_INDEX / Math.max(1, roots.length)))
  for (const root of roots) {
    await collectFiles(root, indexed, seenPaths, skipDirs, 0, 3, Math.min(MAX_INDEX, indexed.length + perRootCap))
    if (indexed.length >= MAX_INDEX) break
  }
  return indexed
}

export function rankFallbackFiles(files: readonly OsFileInfo[], query: string, limit: number): OsFileInfo[] {
  const q = query.trim()
  if (!q) return []
  const scored: Array<{ file: OsFileInfo; score: number }> = []
  for (const file of files) {
    const nameScore = fuzzyMatchScore(file.name, q)
    let score = nameScore
    if (nameScore < 0 || nameScore > 15) {
      const rawPathScore = fuzzyMatchScore(file.path, q, { allowTypo: false, strictTightness: true })
      const pathScore = rawPathScore >= 0 ? rawPathScore + 15 : -1
      score =
        nameScore >= 0 && pathScore >= 0
          ? Math.min(nameScore, pathScore)
          : nameScore >= 0
            ? nameScore
            : pathScore
    }
    if (score >= 0) scored.push({ file, score })
  }
  scored.sort((a, b) => a.score - b.score || a.file.name.length - b.file.name.length || a.file.name.localeCompare(b.file.name))
  return scored.slice(0, Math.max(1, Math.min(30, limit))).map((s) => s.file)
}

export async function listFallbackLogicalDrives(): Promise<ExplorerDriveInfo[]> {
  if (process.platform === 'win32') {
    const candidates = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i))
    const probes = await Promise.all(
      candidates.map((letter) =>
        fsp
          .access(`${letter}:\\`)
          .then(() => letter)
          .catch(() => null)
      )
    )
    const letters = probes.filter((l): l is string => Boolean(l))
    const spaces = await Promise.all(letters.map((l) => statfsWithTimeout(`${l}:\\`, 1500)))
    return letters.map((letter, idx) => ({
      id: `${letter}:\\`,
      rootPath: `${letter}:\\`,
      label: '本地磁盘',
      displayName: `本地磁盘 (${letter}:)`,
      driveType: 'fixed',
      totalBytes: spaces[idx]?.totalBytes,
      freeBytes: spaces[idx]?.freeBytes,
    }))
  }
  const { totalBytes, freeBytes } = await statfsWithTimeout('/', 3000)
  return [
    {
      id: '/',
      rootPath: '/',
      label: '根目录',
      displayName: '根目录 (/)',
      driveType: 'fixed',
      totalBytes,
      freeBytes,
    },
  ]
}

const TRAY_TILE_STEP = 26
const TRAY_SEP_STEP = 11
const TRAY_CHROME_W = 36
const TRAY_SINGLE_ROW_H = 54

export function computeTrayPopupDimensions(
  items: readonly import('@superagent/shared').SystemTrayItem[],
  maxDisplayWidthDip = 1920
): { w: number; h: number } {
  const maxWindowWidth = Math.max(240, Math.floor(maxDisplayWidthDip - 24))
  if (items.length === 0) {
    const contentWidth = 190
    return {
      w: Math.min(maxWindowWidth, Math.max(180, Math.ceil(contentWidth + TRAY_CHROME_W))),
      h: TRAY_SINGLE_ROW_H,
    }
  }

  let pinnedCount = 0
  let overflowCount = 0
  let systemCount = 0
  let systemWidth = 0

  for (const item of items) {
    if (item.kind === 'app') {
      if (item.source === 'pinned') pinnedCount += 1
      else overflowCount += 1
      continue
    }
    systemCount += 1
    if (item.systemKind === 'notifications' && /^\d+$/.test(item.shortLabel)) {
      systemWidth += 40
    } else if (item.systemKind === 'other') {
      systemWidth += Math.min(84, Math.max(28, item.shortLabel.length * 9 + 12)) + 2
    } else {
      systemWidth += TRAY_TILE_STEP
    }
  }

  const appCount = pinnedCount + overflowCount
  let contentWidth = pinnedCount * TRAY_TILE_STEP + overflowCount * TRAY_TILE_STEP + systemWidth
  if (pinnedCount > 0 && overflowCount > 0) contentWidth += TRAY_SEP_STEP
  if (appCount > 0 && systemCount > 0) contentWidth += TRAY_SEP_STEP
  contentWidth += TRAY_SEP_STEP + TRAY_TILE_STEP

  return {
    w: Math.min(maxWindowWidth, Math.max(180, Math.ceil(contentWidth + TRAY_CHROME_W))),
    h: TRAY_SINGLE_ROW_H,
  }
}

export function buildWin32MonitorsSignature(
  monitors: ReadonlyArray<{
    hmonitor?: string
    deviceName?: string
    isPrimary?: boolean
    boundsPx: SimpleRect
    scaleFactor: number
  }>
): string {
  return monitors
    .map(
      (m) =>
        `${m.hmonitor ?? ''}:${(m.deviceName ?? '').toLowerCase()}:${m.isPrimary ? 1 : 0}:${m.boundsPx.x},${m.boundsPx.y},${m.boundsPx.w},${m.boundsPx.h}:${Math.round(m.scaleFactor * 100)}`
    )
    .sort()
    .join('|')
}

function defaultDirExists(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function normalizePathForCompare(
  rawPath: string,
  platform: NodeJS.Platform
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  let normalized = pathApi.resolve(rawPath)
  const root = pathApi.parse(normalized).root
  while (normalized.length > root.length && (normalized.endsWith('/') || normalized.endsWith('\\'))) {
    normalized = normalized.slice(0, -1)
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isPathEqualOrInside(
  candidatePath: string,
  dirPath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!candidatePath || !dirPath) return false
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const cand = normalizePathForCompare(candidatePath, platform)
  const base = normalizePathForCompare(dirPath, platform)
  if (cand === base) return true
  return base.endsWith(pathApi.sep)
    ? cand.startsWith(base)
    : cand.startsWith(base + pathApi.sep)
}

export function resolveDetachedWorkingDir(options: {
  currentCwd: string
  installDir: string
  homeDir?: string
  userdataDir?: string
  tempDir?: string
  platform?: NodeJS.Platform
  dirExists?: (dir: string) => boolean
}): string | null {
  const platform = options.platform ?? process.platform
  const dirExists = options.dirExists ?? defaultDirExists
  if (
    !options.currentCwd ||
    !options.installDir ||
    !isPathEqualOrInside(options.currentCwd, options.installDir, platform)
  ) {
    return null
  }
  for (const cand of [options.homeDir, options.userdataDir, options.tempDir]) {
    if (cand && !isPathEqualOrInside(cand, options.installDir, platform) && dirExists(cand)) {
      return cand
    }
  }
  return null
}

export function resolveAppLaunchCwd(
  target: string,
  options?: {
    homeDir?: string
    tempDir?: string
    installDir?: string
    platform?: NodeJS.Platform
    dirExists?: (dir: string) => boolean
  }
): string {
  const platform = options?.platform ?? process.platform
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const installDir = options?.installDir ?? ''
  const dirExists = options?.dirExists ?? defaultDirExists
  const isSafe = (d: string) =>
    Boolean(d) && (!installDir || !isPathEqualOrInside(d, installDir, platform)) && dirExists(d)

  if (target && pathApi.isAbsolute(target)) {
    const targetDir = pathApi.dirname(target)
    if (isSafe(targetDir)) return targetDir
  }
  const homeDir = options?.homeDir ?? os.homedir()
  if (isSafe(homeDir)) return homeDir
  const tempDir = options?.tempDir ?? os.tmpdir()
  if (tempDir) return tempDir
  return os.tmpdir()
}

export interface HookFlags {
  altTab: boolean
  winD: boolean
  winE: boolean
  winS: boolean
  winW: boolean
  winQ: boolean
  winTap: boolean
  tilingWin: boolean
  winArrow: boolean
  startMenuTakeover: boolean
  winArrowHorizontalOnly: boolean
}

export interface StartAltTabHookOptions {
  pauseAltTab?: boolean
  pauseWinD?: boolean
  enableTilingWin?: boolean
  enableWinArrow?: boolean
  enableWinE?: boolean
  enableWinS?: boolean
  enableWinW?: boolean
  enableWinQ?: boolean
  enableWinTap?: boolean
  enableStartMenuTakeover?: boolean
  winArrowHorizontalOnly?: boolean
}

export function createDefaultHookFlags(): HookFlags {
  return {
    altTab: false,
    winD: true,
    winE: false,
    winS: true,
    winW: false,
    winQ: true,
    winTap: true,
    tilingWin: false,
    winArrow: false,
    startMenuTakeover: true,
    winArrowHorizontalOnly: false,
  }
}

export function buildNativeHookConfigFromFlags(f: HookFlags): NativeHookConfig {
  return {
    altTabEnabled: f.altTab,
    winDEnabled: f.winD,
    winEEnabled: f.winE,
    winSEnabled: f.winS,
    winWEnabled: f.winW,
    winQEnabled: f.winQ,
    winTapEnabled: f.winTap,
    tilingWinEnabled: f.tilingWin,
    winArrowEnabled: f.winArrow,
    startMenuTakeover: f.startMenuTakeover,
    winArrowHorizontalOnly: f.winArrowHorizontalOnly,
  }
}

const HOOK_PROFILE_FIELD_MAP: ReadonlyArray<[keyof NativeHookConfig, keyof HookFlags]> = [
  ['altTabEnabled', 'altTab'],
  ['winDEnabled', 'winD'],
  ['winEEnabled', 'winE'],
  ['winSEnabled', 'winS'],
  ['winWEnabled', 'winW'],
  ['winQEnabled', 'winQ'],
  ['winTapEnabled', 'winTap'],
  ['tilingWinEnabled', 'tilingWin'],
  ['winArrowEnabled', 'winArrow'],
  ['startMenuTakeover', 'startMenuTakeover'],
  ['winArrowHorizontalOnly', 'winArrowHorizontalOnly'],
]

export function applyHookProfileToFlags(f: HookFlags, profile: Partial<NativeHookConfig>): void {
  for (const [k, fk] of HOOK_PROFILE_FIELD_MAP) {
    if (profile[k] !== undefined) f[fk] = Boolean(profile[k])
  }
}

export function mapStartAltTabOptionsToProfile(
  o?: StartAltTabHookOptions
): Partial<NativeHookConfig> {
  return {
    altTabEnabled: !o?.pauseAltTab,
    winDEnabled: !o?.pauseWinD,
    winEEnabled: o?.enableWinE,
    winSEnabled: o?.enableWinS,
    winWEnabled: o?.enableWinW,
    winQEnabled: o?.enableWinQ,
    winTapEnabled: o?.enableWinTap,
    tilingWinEnabled: o?.enableTilingWin,
    winArrowEnabled: o?.enableWinArrow,
    startMenuTakeover: o?.enableStartMenuTakeover,
    winArrowHorizontalOnly: o?.winArrowHorizontalOnly,
  }
}

export function formatAltTabHookStatusMessage(
  transportActive: boolean,
  altTabEnabled: boolean
): string {
  if (!transportActive) return 'Rust 原生底座未连接'
  return altTabEnabled ? 'rust-native · 已接管 Alt+Tab 窗口切换' : 'rust-native · Alt+Tab 钩子已暂停'
}

export interface MruWindowState {
  order: string[]
  minimized: Set<string>
}

export interface MruGuardWindow {
  mruGuardUntil: number
  lastRestoredHwnds: readonly string[]
  minimizedHwnds: readonly string[]
}

export function recordMruForeground(
  mru: MruWindowState,
  guard: MruGuardWindow,
  hwndStr: string,
  now = Date.now()
): void {
  if (!hwndStr || hwndStr === '0') return
  mru.minimized.delete(hwndStr)
  if (
    now < guard.mruGuardUntil &&
    (guard.lastRestoredHwnds.includes(hwndStr) || guard.minimizedHwnds.includes(hwndStr))
  ) {
    return
  }
  const i = mru.order.indexOf(hwndStr)
  if (i === 0) return
  if (i > 0) mru.order.splice(i, 1)
  mru.order.unshift(hwndStr)
  if (mru.order.length > 64) mru.order.length = 64
}

export function demoteMruWindow(mru: MruWindowState, hwndStr: string): void {
  if (!hwndStr || hwndStr === '0') return
  const i = mru.order.indexOf(hwndStr)
  if (i >= 0) mru.order.splice(i, 1)
  mru.order.push(hwndStr)
  if (mru.order.length > 64) mru.order.splice(0, mru.order.length - 64)
}

export function recordMruMinimized(
  mru: MruWindowState,
  guard: MruGuardWindow,
  hwndStr: string,
  now = Date.now()
): void {
  if (!hwndStr || hwndStr === '0') return
  mru.minimized.add(hwndStr)
  if (now < guard.mruGuardUntil && guard.minimizedHwnds.includes(hwndStr)) return
  const i = mru.order.indexOf(hwndStr)
  if (i >= 0) {
    mru.order.splice(i, 1)
    mru.order.push(hwndStr)
  }
}

export function recordMruDestroyed(mru: MruWindowState, hwndStr: string): void {
  if (!hwndStr || hwndStr === '0') return
  mru.minimized.delete(hwndStr)
  const i = mru.order.indexOf(hwndStr)
  if (i >= 0) mru.order.splice(i, 1)
}

export interface ShowDesktopRuntimeState {
  active: boolean
  scope: ShowDesktopScope
  displayId: string | null
  minimizedHwnds: string[]
  prevForegroundHwnd: string | null
  lastRestoredHwnds: string[]
  savedMruOrder: string[] | null
  mruGuardUntil: number
}

export function createInitialShowDesktopState(): ShowDesktopRuntimeState {
  return {
    active: false,
    scope: 'all',
    displayId: null,
    minimizedHwnds: [],
    prevForegroundHwnd: null,
    lastRestoredHwnds: [],
    savedMruOrder: null,
    mruGuardUntil: 0,
  }
}

export function buildShowDesktopTransition(s: ShowDesktopRuntimeState) {
  const scope = s.scope
  const base: {
    active: boolean
    minimizedHwnds: string[]
    restoredHwnds: string[]
    scope: ShowDesktopScope
    displayId?: string
  } = {
    active: s.active,
    minimizedHwnds: [...s.minimizedHwnds],
    restoredHwnds: [...s.lastRestoredHwnds],
    scope,
  }
  if (scope !== 'active-monitor') {
    Object.defineProperty(base, 'scope', {
      value: scope,
      enumerable: false,
      configurable: true,
      writable: true,
    })
  } else if (s.displayId) {
    base.displayId = s.displayId
  }
  return base
}

export function executeShowDesktopToggleState(
  state: ShowDesktopRuntimeState,
  mru: MruWindowState,
  windows: OsWindowInfo[],
  options?: {
    scope?: ShowDesktopScope
    activeDisplayId?: string
    excludeDisplayIds?: readonly string[]
    excludeHwnds?: readonly string[]
  }
): { action: 'minimize' | 'restore' | 'none'; hwnds: string[]; prevForegroundHwnd?: string | null } {
  const scope: ShowDesktopScope = options?.scope ?? 'all'
  const excluded = options?.excludeDisplayIds?.length ? new Set(options.excludeDisplayIds) : null
  const excludedHwnds = options?.excludeHwnds?.length ? new Set(options.excludeHwnds) : null
  state.scope = scope
  state.displayId = scope === 'active-monitor' ? (options?.activeDisplayId ?? null) : null
  const scoped = windows.filter(
    (w) =>
      !excludedHwnds?.has(w.hwnd) &&
      !(excluded && w.displayId && excluded.has(w.displayId)) &&
      (scope !== 'active-monitor' || !options?.activeDisplayId || w.displayId === options.activeDisplayId)
  )
  const plan = planShowDesktopToggle(scoped, state.minimizedHwnds)
  if (plan.action === 'minimize') {
    const visibleSet = new Set(plan.hwnds)
    state.savedMruOrder = [...plan.hwnds, ...mru.order.filter((h) => !visibleSet.has(h))].slice(0, 64)
    state.mruGuardUntil = Date.now() + 1500
    state.minimizedHwnds = plan.hwnds
    state.prevForegroundHwnd = plan.prevForegroundHwnd ?? null
    state.lastRestoredHwnds = []
    state.active = true
    return { action: 'minimize', hwnds: plan.hwnds, prevForegroundHwnd: state.prevForegroundHwnd }
  }
  if (plan.action === 'restore') {
    const prevFg = state.prevForegroundHwnd
    if (state.savedMruOrder) {
      const seen = new Set(state.savedMruOrder)
      mru.order = [...state.savedMruOrder, ...mru.order.filter((h) => !seen.has(h))].slice(0, 64)
    }
    state.lastRestoredHwnds = [...plan.hwnds]
    state.mruGuardUntil = Date.now() + 800
    for (const h of plan.hwnds) mru.minimized.delete(h)
    state.minimizedHwnds = []
    state.prevForegroundHwnd = null
    state.savedMruOrder = null
    state.active = false
    return { action: 'restore', hwnds: plan.hwnds, prevForegroundHwnd: prevFg }
  }
  state.lastRestoredHwnds = []
  state.active = true
  return { action: 'none', hwnds: [] }
}

export function computeTopAppBarRectPx(
  displayBounds: SimpleRect,
  scaleFactor: number,
  heightDip: number,
  boundsPx?: SimpleRect
): {
  leftPx: number
  topPx: number
  rightPx: number
  heightPx: number
  rectPx: SimpleRect
  dipBounds: SimpleRect
} {
  const sf = scaleFactor > 0 ? scaleFactor : 1
  const leftPx = boundsPx ? boundsPx.x : Math.round(displayBounds.x * sf)
  const topPx = boundsPx ? boundsPx.y : Math.round(displayBounds.y * sf)
  const rightPx = boundsPx ? boundsPx.x + boundsPx.w : Math.round((displayBounds.x + displayBounds.w) * sf)
  const heightPx = Math.round(heightDip * sf)
  const barW = Math.max(320, rightPx - leftPx)
  const barH = Math.max(16, heightPx)
  return {
    leftPx,
    topPx,
    rightPx,
    heightPx,
    rectPx: { x: leftPx, y: topPx, w: barW, h: barH },
    dipBounds: { x: Math.round(leftPx / sf), y: Math.round(topPx / sf), w: Math.max(320, Math.round(barW / sf)), h: heightDip },
  }
}

export function computeBottomAppBarRectPx(
  displayBounds: SimpleRect,
  scaleFactor: number,
  heightDip: number,
  boundsPx?: SimpleRect
): {
  leftPx: number
  topPx: number
  rightPx: number
  bottomPx: number
  heightPx: number
  rectPx: SimpleRect
  dipBounds: SimpleRect
} {
  const sf = scaleFactor > 0 ? scaleFactor : 1
  const leftPx = boundsPx ? boundsPx.x : Math.round(displayBounds.x * sf)
  const rightPx = boundsPx ? boundsPx.x + boundsPx.w : Math.round((displayBounds.x + displayBounds.w) * sf)
  const bottomPx = boundsPx ? boundsPx.y + boundsPx.h : Math.round((displayBounds.y + displayBounds.h) * sf)
  const heightPx = Math.max(16, Math.round(heightDip * sf))
  const topPx = bottomPx - heightPx
  const barW = Math.max(320, rightPx - leftPx)
  return {
    leftPx,
    topPx,
    rightPx,
    bottomPx,
    heightPx,
    rectPx: { x: leftPx, y: topPx, w: barW, h: heightPx },
    dipBounds: {
      x: Math.round(leftPx / sf),
      y: Math.round(topPx / sf),
      w: Math.max(320, Math.round(barW / sf)),
      h: heightDip,
    },
  }
}

export function buildTopmostBandScanResult(
  entry: { externalWindows?: TopmostExternalWindowInfo[]; shellZByHwnd?: Record<string, number> } | undefined,
  trackedShellHwnds?: ReadonlySet<string>
): TopmostBandScanResult {
  const shellZByHwnd = new Map<string, number>()
  if (entry?.shellZByHwnd) {
    for (const [k, v] of Object.entries(entry.shellZByHwnd)) {
      if (!trackedShellHwnds || trackedShellHwnds.has(k)) shellZByHwnd.set(k, v)
    }
  }
  return {
    externalWindows: entry?.externalWindows
      ? entry.externalWindows.map((w) => ({ ...w, boundsPx: { ...w.boundsPx } }))
      : [],
    shellZByHwnd,
  }
}
