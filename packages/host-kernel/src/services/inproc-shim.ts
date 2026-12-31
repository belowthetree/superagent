import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import type { SimpleRect } from '@superagent/shared'
import { resolveUnpackedPath } from './asar-path'

export interface InprocShimBindings {
  clampWindowPosToBottom(
    lParamBuf: Buffer,
    preventActivate: boolean,
    explicitHwnd: bigint,
    ownHwndsBuf: Buffer,
    fallbackOnly?: boolean
  ): boolean
  getBufferAddress(buf: Buffer): bigint
  registerDwmThumbnail(destHwnd: bigint, sourceHwnd: bigint): bigint
  updateDwmThumbnail(
    thumbId: bigint,
    left: number,
    top: number,
    right: number,
    bottom: number,
    opacity: number,
    visible: boolean,
    sourceClientAreaOnly: boolean
  ): boolean
  unregisterDwmThumbnail(thumbId: bigint): boolean
  queryDwmThumbnailSourceSize(thumbId: bigint): { w: number; h: number } | null
  applyWin11RoundedCardChrome(hwnd: bigint, focused: boolean): boolean
  disableDwmTransitions(hwnd: bigint): boolean
  signalLauncherReady(eventName: string): boolean
  getPhysicalWindowRect(hwnd: bigint): SimpleRect | null
}

let cachedShim: InprocShimBindings | null = null
let loadAttempted = false
let warnedOnce = false

function warnOnce(msg: string): void {
  if (warnedOnce) return
  warnedOnce = true
  console.warn(`[sa-inproc-shim] ${msg}`)
}

function getRuntimeRequire(): NodeJS.Require {
  const base =
    typeof __filename === 'string' && __filename
      ? __filename
      : path.join(process.cwd(), 'package.json')
  return createRequire(base)
}

function candidateShimPaths(repoRoot?: string): string[] {
  const out: string[] = []
  if (repoRoot) {
    out.push(resolveUnpackedPath(path.join(repoRoot, 'out', 'native', 'sa-inproc-shim.node')))
  }
  if (typeof __dirname === 'string' && __dirname) {
    out.push(resolveUnpackedPath(path.resolve(__dirname, '..', 'native', 'sa-inproc-shim.node')))
    out.push(
      resolveUnpackedPath(
        path.resolve(__dirname, '..', '..', '..', '..', 'out', 'native', 'sa-inproc-shim.node')
      )
    )
  }
  out.push(resolveUnpackedPath(path.join(process.cwd(), 'out', 'native', 'sa-inproc-shim.node')))
  return Array.from(new Set(out))
}

export function loadInprocShim(repoRoot?: string): InprocShimBindings | null {
  if (process.platform !== 'win32') return null
  if (loadAttempted) return cachedShim
  loadAttempted = true

  const candidates = candidateShimPaths(repoRoot)
  const existing = candidates.find((p) => {
    try {
      return fs.existsSync(p)
    } catch {
      return false
    }
  })
  if (!existing) {
    warnOnce(`sa-inproc-shim.node not found (searched ${candidates.join(', ')}); falling back safely.`)
    return null
  }
  try {
    const req = getRuntimeRequire()
    const mod = req(existing) as Partial<InprocShimBindings>
    if (
      typeof mod?.clampWindowPosToBottom !== 'function' ||
      typeof mod?.getPhysicalWindowRect !== 'function'
    ) {
      warnOnce(`Loaded ${existing} but expected exports are missing; falling back safely.`)
      return null
    }
    cachedShim = mod as InprocShimBindings
    return cachedShim
  } catch (err) {
    warnOnce(
      `Failed to load ${existing}: ${err instanceof Error ? err.message : String(err)}; falling back safely.`
    )
    return null
  }
}

export function packHwndArrayBuffer(hwnds?: ReadonlySet<bigint> | readonly bigint[]): Buffer {
  if (!hwnds) return Buffer.alloc(0)
  const list = Array.isArray(hwnds) ? hwnds : Array.from(hwnds)
  if (list.length === 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(list.length * 8)
  for (let i = 0; i < list.length; i++) {
    buf.writeBigUInt64LE(BigInt.asUintN(64, list[i] ?? 0n), i * 8)
  }
  return buf
}

export function resetInprocShimCacheForTest(): void {
  cachedShim = null
  loadAttempted = false
  warnedOnce = false
}
