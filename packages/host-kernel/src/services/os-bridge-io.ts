import path from 'node:path'
import { spawn } from 'node:child_process'
import type {
  ExplorerDriveInfo,
  HyprDirection,
  NativeCoreTransport,
  OsAppInfo,
  OsFileInfo,
  SearchBackendMode,
  SimpleRect,
  SystemTrayActionRequest,
  SystemTrayItem,
  SystemTrayItemRectReport,
  SystemTrayListResult,
  TrayBackendMode,
} from '@superagent/shared'
import type { SwitcherNavDir } from './window-switcher'
import type { BinaryBlobCollector } from './native-core-transport'
import {
  fileExistsAsync,
  indexFallbackFiles,
  isUncOrNetworkPath,
  listFallbackLogicalDrives,
  rankFallbackFiles,
  resolveAppLaunchCwd,
  resolveSystemAppIconTarget,
  scanFallbackApplications,
  withTimeout,
  yieldToEventLoop,
} from './os-bridge-helpers'
import { ICON_CACHE_MAX } from './win32-constants'

export interface ElectronOsDeps {
  globalShortcut?: Electron.GlobalShortcut
  clipboard?: Electron.Clipboard
  shell?: Electron.Shell
  app?: Electron.App
  dialog?: Electron.Dialog
  screen?: Electron.Screen
}

export type AltTabHookEvent =
  | { type: 'ready' }
  | { type: 'alt-tab'; shift: boolean }
  | { type: 'ctrl-alt-tab'; shift: boolean }
  | { type: 'win-d' }
  | { type: 'win-e' }
  | { type: 'win-s' }
  | { type: 'win-w' }
  | { type: 'win-q' }
  | { type: 'win-arrow'; dir: HyprDirection }
  | { type: 'ctrl-win-arrow'; dir: HyprDirection }
  | { type: 'shift-win-arrow'; dir: 'l' | 'r' }
  | { type: 'win-n' }
  | { type: 'win-m' }
  | { type: 'alt-space' }
  | { type: 'win-tap' }
  | { type: 'outside-click' }
  | { type: 'alt-release' }
  | { type: 'confirm' }
  | { type: 'close-selected' }
  | { type: 'cancel' }
  | { type: 'nav'; dir: SwitcherNavDir }
  | { type: 'win-foreground'; hwnd: string }
  | { type: 'win-show'; hwnd: string }
  | { type: 'win-hide'; hwnd: string }
  | { type: 'win-destroy'; hwnd: string }
  | { type: 'win-minimize'; hwnd: string }
  | { type: 'win-restore'; hwnd: string }
  | { type: 'win-drag-start'; hwnd: string }
  | { type: 'win-drag-move'; hwnd: string; x: number; y: number; shift: boolean }
  | { type: 'win-drag-end'; hwnd: string; x: number; y: number; shift: boolean }
  | { type: 'tray-corner-hover' }
  | { type: 'start-menu-intercepted' }
  | { type: 'error'; message: string }

export interface TopmostExternalWindowInfo {
  hwnd: string
  pid: number
  processName?: string
  windowClass: string
  title: string
  boundsPx: SimpleRect
  zIndex: number
  isToolWindow: boolean
  isAppWindow: boolean
  isLayered: boolean
  isNoActivate: boolean
  ownerHwnd: string
}

export interface TopmostBandScanResult {
  externalWindows: TopmostExternalWindowInfo[]
  shellZByHwnd: Map<string, number>
}

export const APP_ICON_BATCH_MAX = 32
export const APP_ICON_CONCURRENCY = 4
export const ELECTRON_ICON_TIMEOUT_MS = 1500

export function putLruIcon(cache: Map<string, string | null>, key: string, value: string | null): void {
  if (cache.has(key)) cache.delete(key)
  else if (cache.size >= ICON_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, value)
}

export async function tryElectronFileIcon(
  electronDeps: ElectronOsDeps,
  filePath: string
): Promise<string | null> {
  const app = electronDeps.app
  if (!app?.getFileIcon || !filePath || isUncOrNetworkPath(filePath)) return null
  try {
    const p = Promise.resolve(app.getFileIcon(filePath, { size: 'normal' }))
      .then((img) => (img.isEmpty() ? null : img.toDataURL()))
      .catch(() => null)
    return await withTimeout(p, ELECTRON_ICON_TIMEOUT_MS, null)
  } catch {
    return null
  }
}

export async function resolveSingleAppIconFallback(
  electronDeps: ElectronOsDeps,
  target: string
): Promise<string | null> {
  if (isUncOrNetworkPath(target)) return null
  const lower = target.toLowerCase()
  if (process.platform === 'win32' && lower.endsWith('.lnk')) {
    try {
      await yieldToEventLoop()
      const link = electronDeps.shell?.readShortcutLink?.(target)
      if (link?.icon && (await fileExistsAsync(link.icon))) {
        const u = await tryElectronFileIcon(electronDeps, link.icon)
        if (u) return u
      }
      if (link?.target && (await fileExistsAsync(link.target))) {
        const u = await tryElectronFileIcon(electronDeps, link.target)
        if (u) return u
      }
    } catch {
      // fall through
    }
  } else if (lower.endsWith(':') || (!path.isAbsolute(target) && process.platform === 'win32')) {
    const resolved = resolveSystemAppIconTarget(target)
    if (resolved) return tryElectronFileIcon(electronDeps, resolved)
  }
  return tryElectronFileIcon(electronDeps, target)
}

export async function fetchAppIconsBatch(opts: {
  targets: string[]
  iconCache: Map<string, string | null>
  inFlightIcons: Map<string, Promise<string | null>>
  transport: NativeCoreTransport | null
  blobCollector: BinaryBlobCollector
  electronDeps: ElectronOsDeps
  appCache: OsAppInfo[]
}): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  if (!Array.isArray(opts.targets) || opts.targets.length === 0) return result
  const unique = Array.from(
    new Set(opts.targets.filter((t): t is string => typeof t === 'string' && t.length > 0))
  ).slice(0, APP_ICON_BATCH_MAX)
  const missing: string[] = []
  for (const t of unique) {
    if (opts.iconCache.has(t)) {
      const hit = opts.iconCache.get(t) ?? null
      putLruIcon(opts.iconCache, t, hit)
      if (hit) result[t] = hit
    } else if (!isUncOrNetworkPath(t)) {
      missing.push(t)
    }
  }
  if (missing.length > 0 && opts.transport?.isConnected()) {
    try {
      const res = await opts.transport.request<{
        blobs?: Array<{ target: string; blobId: string; mime: string }>
      }>('icons.extractBatch', { targets: missing }, { timeoutMs: 6000 })
      await Promise.all(
        (res?.blobs ?? []).map(async (b) => {
          const blob = await opts.blobCollector.waitFor(b.blobId, 3000)
          if (blob && blob.data.length > 0) {
            const url = `data:${b.mime || 'image/png'};base64,${blob.data.toString('base64')}`
            putLruIcon(opts.iconCache, b.target, url)
            result[b.target] = url
          }
        })
      )
    } catch {
      // fall back to Electron icon loader
    }
  }
  const stillMissing = missing.filter((t) => !opts.iconCache.has(t))
  let idx = 0
  await Promise.all(
    Array.from({ length: Math.min(APP_ICON_CONCURRENCY, stillMissing.length) }, async () => {
      while (idx < stillMissing.length) {
        const target = stillMissing[idx++]
        let task = opts.inFlightIcons.get(target)
        if (!task) {
          task = resolveSingleAppIconFallback(opts.electronDeps, target).finally(() =>
            opts.inFlightIcons.delete(target)
          )
          opts.inFlightIcons.set(target, task)
        }
        const url = await task
        putLruIcon(opts.iconCache, target, url)
        if (url) result[target] = url
      }
    })
  )
  if (opts.appCache.length > 0 && Object.keys(result).length > 0) {
    for (const app of opts.appCache) if (result[app.path]) app.icon = result[app.path]
  }
  return result
}

export async function scanAppsViaBridge(
  appCache: { ts: number; apps: OsAppInfo[] },
  iconCache: Map<string, string | null>,
  transport: NativeCoreTransport | null
): Promise<OsAppInfo[]> {
  if (Date.now() - appCache.ts < 60_000 && appCache.apps.length > 0) {
    for (const app of appCache.apps) {
      if (!app.icon && iconCache.has(app.path)) app.icon = iconCache.get(app.path) ?? undefined
    }
    return appCache.apps
  }
  let apps: OsAppInfo[] = []
  if (transport?.isConnected()) {
    try {
      const res = await transport.request<{ apps?: OsAppInfo[] }>('apps.scan', {}, { timeoutMs: 8000 })
      if (Array.isArray(res?.apps)) apps = res.apps
    } catch {
      // fallback below
    }
  }
  if (apps.length === 0) apps = await scanFallbackApplications()
  for (const app of apps) if (iconCache.has(app.path)) app.icon = iconCache.get(app.path) ?? undefined
  appCache.ts = Date.now()
  appCache.apps = apps
  return appCache.apps
}

export async function searchFilesViaBridge(opts: {
  query: string
  limit: number
  searchBackend: SearchBackendMode
  repoRoot?: string
  transport: NativeCoreTransport | null
  fileCache: { ts: number; files: OsFileInfo[] }
}): Promise<OsFileInfo[]> {
  const q = opts.query.trim()
  if (!q) return []
  const maxItems = Math.max(1, Math.min(30, opts.limit))
  if (opts.transport?.isConnected()) {
    try {
      const res = await opts.transport.request<{ items?: OsFileInfo[] }>(
        'files.search',
        { query: q, limit: maxItems, searchBackend: opts.searchBackend, repoRoot: opts.repoRoot },
        { timeoutMs: 4000 }
      )
      if (Array.isArray(res?.items)) return res.items
    } catch {
      // fallback below
    }
  }
  if (Date.now() - opts.fileCache.ts >= 60_000 || opts.fileCache.files.length === 0) {
    opts.fileCache.files = await indexFallbackFiles(opts.repoRoot)
    opts.fileCache.ts = Date.now()
  }
  return rankFallbackFiles(opts.fileCache.files, q, maxItems)
}

export async function listDrivesViaBridge(
  transport: NativeCoreTransport | null
): Promise<ExplorerDriveInfo[]> {
  if (transport?.isConnected()) {
    try {
      const res = await transport.request<{ drives?: ExplorerDriveInfo[] }>(
        'drives.list',
        {},
        { timeoutMs: 5000 }
      )
      if (Array.isArray(res?.drives) && res.drives.length > 0) return res.drives
    } catch {
      // fallback below
    }
  }
  return listFallbackLogicalDrives()
}

export async function launchOsApp(electronDeps: ElectronOsDeps, target: string): Promise<boolean> {
  if (!target) return false
  try {
    if (
      (target.startsWith('ms-settings:') ||
        target.startsWith('shell:') ||
        target.startsWith('steam://') ||
        target.endsWith('.lnk')) &&
      electronDeps.shell
    ) {
      await electronDeps.shell.openPath(target)
      return true
    }
    if (/^https?:\/\//i.test(target)) return openOsExternal(electronDeps, target)
    const launchCwd = resolveAppLaunchCwd(target, {
      installDir: path.dirname(process.execPath),
    })
    if (process.platform === 'darwin' && target.endsWith('.app')) {
      spawn('open', [target], { detached: true, stdio: 'ignore', cwd: launchCwd }).unref()
      return true
    }
    spawn(target, [], {
      detached: true,
      stdio: 'ignore',
      shell: target.includes(' '),
      cwd: launchCwd,
    }).unref()
    return true
  } catch {
    return electronDeps.shell ? (await electronDeps.shell.openPath(target)) === '' : false
  }
}

export async function openOsExternal(electronDeps: ElectronOsDeps, url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url) && !/^ms-settings:/i.test(url)) {
    throw new Error(`Unsupported external URL scheme: ${url}`)
  }
  if (!electronDeps.shell) return false
  await electronDeps.shell.openExternal(url)
  return true
}

export async function pickDirectoryViaDialog(
  electronDeps: ElectronOsDeps,
  parentWindow?: Electron.BrowserWindow | null
): Promise<string | null> {
  const dlg = electronDeps.dialog
  if (!dlg) return null
  try {
    const opts: Electron.OpenDialogOptions = {
      title: '选择工作区目录',
      properties: ['openDirectory', 'createDirectory'],
    }
    const parent =
      parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible() ? parentWindow : null
    const res = parent ? await dlg.showOpenDialog(parent, opts) : await dlg.showOpenDialog(opts)
    return res.canceled || res.filePaths.length === 0 ? null : (res.filePaths[0] ?? null)
  } catch {
    return null
  }
}

export async function pickFilesViaDialog(
  electronDeps: ElectronOsDeps,
  parentWindow?: Electron.BrowserWindow | null,
  defaultPath?: string,
  opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }
): Promise<string[]> {
  const dlg = electronDeps.dialog
  if (!dlg) return []
  try {
    const dialogOpts: Electron.OpenDialogOptions = {
      title: opts?.title ?? '选择要引用的文件',
      ...(defaultPath ? { defaultPath } : {}),
      ...(opts?.filters?.length ? { filters: opts.filters } : {}),
      properties: ['openFile', 'multiSelections'],
    }
    const parent =
      parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible() ? parentWindow : null
    const res = parent
      ? await dlg.showOpenDialog(parent, dialogOpts)
      : await dlg.showOpenDialog(dialogOpts)
    return res.canceled || !Array.isArray(res.filePaths) ? [] : res.filePaths
  } catch {
    return []
  }
}

interface ProxyTrayIconRecord {
  id: string
  pinKey?: string
  tip?: string
  hidden?: boolean
  isSelf?: boolean
  flashing?: boolean
  exePath?: string | null
  iconPngBase64?: string | null
}

function normalizeProxyTrayIcons(
  records: ProxyTrayIconRecord[],
  ownTrayIconDataUrl?: string
): SystemTrayItem[] {
  const out: SystemTrayItem[] = []
  records.forEach((rec, idx) => {
    if (!rec || rec.hidden) return
    const exeStem = rec.exePath ? path.basename(rec.exePath, path.extname(rec.exePath)) : ''
    const rawTip = (rec.tip ?? '').trim()
    const firstLine = rawTip.split(/\r?\n/)[0]?.trim() || exeStem || '应用'
    const shortLabel = firstLine.length > 28 ? `${firstLine.slice(0, 27)}…` : firstLine
    const iconDataUrl = rec.isSelf && ownTrayIconDataUrl
      ? ownTrayIconDataUrl
      : rec.iconPngBase64
        ? `data:image/png;base64,${rec.iconPngBase64}`
        : undefined
    out.push({
      id: `proxy:${rec.id}`,
      source: 'overflow',
      index: idx,
      kind: 'app',
      name: rawTip || exeStem || shortLabel,
      shortLabel,
      ...(iconDataUrl ? { iconDataUrl } : {}),
      ...(rec.isSelf ? { isSelf: true } : {}),
      ...(rec.pinKey ? { pinKey: rec.pinKey } : {}),
      ...(rec.flashing ? { flashing: true } : {}),
      proxyKey: rec.id,
      origin: 'proxy',
    })
  })
  return out
}

export async function listSystemTrayItemsViaBridge(opts: {
  trayBackend: TrayBackendMode
  repoRoot?: string
  transport: NativeCoreTransport | null
  mirrorTrayIcons: unknown[]
  ownTrayIconDataUrl?: string
  systemSummaryItems?: SystemTrayItem[]
}): Promise<SystemTrayListResult> {
  if (opts.trayBackend === 'uia-legacy') {
    return {
      ok: false,
      supported: false,
      items: [],
      error: 'tray_bridge_retired',
    }
  }

  let proxyActive = false
  let proxyRecords: ProxyTrayIconRecord[] = []
  if (opts.transport?.isConnected()) {
    try {
      const res = await opts.transport.request<{
        ok?: boolean
        proxyActive?: boolean
        items?: ProxyTrayIconRecord[]
      }>('tray.list', {}, { timeoutMs: 1500 })
      proxyActive = Boolean(res?.proxyActive)
      if (Array.isArray(res?.items)) {
        proxyRecords = res.items
      }
    } catch {
      if (opts.mirrorTrayIcons.length > 0) {
        proxyActive = true
        proxyRecords = opts.mirrorTrayIcons as ProxyTrayIconRecord[]
      }
    }
  }
  const proxyApps = normalizeProxyTrayIcons(proxyRecords, opts.ownTrayIconDataUrl)
  const systemItems = Array.isArray(opts.systemSummaryItems) ? opts.systemSummaryItems : []

  if (proxyApps.length > 0 || systemItems.length > 0) {
    return { ok: true, supported: true, items: [...proxyApps, ...systemItems] }
  }
  if (proxyActive) {
    return { ok: true, supported: true, items: [] }
  }
  if (process.platform !== 'win32') {
    return { ok: false, supported: false, items: [], error: 'unsupported_platform' }
  }
  return {
    ok: false,
    supported: true,
    items: [],
    error: 'tray_proxy_unavailable',
  }
}

export async function invokeSystemTrayItemViaBridge(opts: {
  req: SystemTrayActionRequest
  repoRoot?: string
  transport: NativeCoreTransport | null
  canMutateOs: boolean
  popUpOwnTrayMenu?: () => boolean
}): Promise<{ ok: boolean; error?: string }> {
  if (opts.req.isSelf) {
    return opts.popUpOwnTrayMenu?.() ? { ok: true } : { ok: false, error: 'self_tray_unavailable' }
  }
  if (opts.req.proxyKey && opts.transport?.isConnected() && opts.canMutateOs) {
    try {
      const res = await opts.transport.request<{ ok?: boolean }>(
        'tray.invoke',
        {
          id: opts.req.proxyKey,
          ...(typeof opts.req.screenX === 'number' ? { screenX: Math.round(opts.req.screenX) } : {}),
          ...(typeof opts.req.screenY === 'number' ? { screenY: Math.round(opts.req.screenY) } : {}),
          ...(opts.req.rectPx ? { rectPx: opts.req.rectPx } : {}),
        },
        { timeoutMs: 2500 }
      )
      return res?.ok ? { ok: true } : { ok: false, error: 'proxy_invoke_failed' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'proxy_invoke_failed' }
    }
  }
  return {
    ok: false,
    error: process.platform === 'win32' ? 'tray_proxy_unavailable' : 'unsupported_platform',
  }
}

export async function openSystemTrayContextMenuViaBridge(opts: {
  req: SystemTrayActionRequest
  repoRoot?: string
  transport: NativeCoreTransport | null
  canMutateOs: boolean
  popUpOwnTrayMenu?: () => boolean
}): Promise<{ ok: boolean; error?: string }> {
  if (opts.req.isSelf) {
    return opts.popUpOwnTrayMenu?.() ? { ok: true } : { ok: false, error: 'self_tray_unavailable' }
  }
  if (opts.req.proxyKey && opts.transport?.isConnected() && opts.canMutateOs) {
    try {
      const res = await opts.transport.request<{ ok?: boolean }>(
        'tray.contextMenu',
        {
          id: opts.req.proxyKey,
          ...(typeof opts.req.screenX === 'number' ? { screenX: Math.round(opts.req.screenX) } : {}),
          ...(typeof opts.req.screenY === 'number' ? { screenY: Math.round(opts.req.screenY) } : {}),
          ...(opts.req.rectPx ? { rectPx: opts.req.rectPx } : {}),
        },
        { timeoutMs: 2500 }
      )
      return res?.ok ? { ok: true } : { ok: false, error: 'proxy_context_menu_failed' }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'proxy_context_menu_failed' }
    }
  }
  return {
    ok: false,
    error: process.platform === 'win32' ? 'tray_proxy_unavailable' : 'unsupported_platform',
  }
}

export function reportTrayItemRectsViaBridge(opts: {
  transport: NativeCoreTransport | null
  canMutateOs: boolean
  rects: SystemTrayItemRectReport[]
  fallbackRectPx?: SimpleRect
}): boolean {
  if (!opts.transport?.isConnected() || !opts.canMutateOs) return false
  const mapped = opts.rects
    .filter((r) => Boolean(r?.proxyKey && r?.rectPx))
    .map((r) => ({ id: r.proxyKey!, rectPx: r.rectPx }))
  opts.transport.fire('tray.reportRects', {
    rects: mapped,
    ...(opts.fallbackRectPx ? { fallbackRectPx: opts.fallbackRectPx } : {}),
  })
  return true
}
