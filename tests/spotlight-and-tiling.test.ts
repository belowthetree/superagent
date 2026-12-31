import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  computeFocusBorderDipRect,
  computeFocusBorderOverlayLayout,
  evaluateSpotlightMath,
} from '@superagent/shared'
import {
  IpcGatewayService,
  NamedPipeTransport,
  OSBridgeService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { vi } from 'vitest'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Spotlight math evaluator', () => {
  it('evaluates arithmetic, precedence, parentheses, percentages, functions, and cleans floats', () => {
    expect(evaluateSpotlightMath('1 + 2 * 3')?.result).toBe('7')
    expect(evaluateSpotlightMath('(1 + 2) * 3')?.result).toBe('9')
    expect(evaluateSpotlightMath('15% * 200')?.result).toBe('30')
    expect(evaluateSpotlightMath('50%')?.result).toBe('0.5')
    expect(evaluateSpotlightMath('10 % 3')?.result).toBe('1')
    expect(evaluateSpotlightMath('sqrt(144)')?.result).toBe('12')
    expect(evaluateSpotlightMath('2^10')?.result).toBe('1024')
    expect(evaluateSpotlightMath('0.1 + 0.2')?.result).toBe('0.3')
    expect(evaluateSpotlightMath('6 × 7')?.result).toBe('42')
    expect(evaluateSpotlightMath('20 ÷ 4')?.result).toBe('5')
  })

  it('rejects plain numbers, division by zero, and non-math text', () => {
    expect(evaluateSpotlightMath('')).toBeNull()
    expect(evaluateSpotlightMath('2026')).toBeNull()
    expect(evaluateSpotlightMath('notepad')).toBeNull()
    expect(evaluateSpotlightMath('1 / 0')).toBeNull()
    expect(evaluateSpotlightMath('foo(1)')).toBeNull()
    expect(evaluateSpotlightMath('((1+2)')).toBeNull()
  })
})

describe('OSBridgeService.searchFiles', () => {
  it('indexes repoRoot files, ranks filename matches ahead of path matches, ignores node_modules/.git', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-spotlight-files-'))
    tempDirs.push(dir)

    await fsp.mkdir(path.join(dir, 'docs', 'alpha-folder'), { recursive: true })
    await fsp.mkdir(path.join(dir, 'node_modules', 'alpha-pkg'), { recursive: true })
    await fsp.mkdir(path.join(dir, '.git'), { recursive: true })

    const directFile = path.join(dir, 'alpha-report.md')
    const nestedFile = path.join(dir, 'docs', 'alpha-folder', 'summary.txt')
    const ignoredNm = path.join(dir, 'node_modules', 'alpha-pkg', 'alpha.js')
    const ignoredGit = path.join(dir, '.git', 'alpha-config')

    await fsp.writeFile(directFile, 'hello', 'utf8')
    await fsp.writeFile(nestedFile, 'world', 'utf8')
    await fsp.writeFile(ignoredNm, 'ignored', 'utf8')
    await fsp.writeFile(ignoredGit, 'ignored', 'utf8')

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    expect(await osBridge.searchFiles('')).toEqual([])
    const hits = await osBridge.searchFiles('alpha-report')
    expect(hits.some((h) => h.path === directFile)).toBe(true)

    const ranked = await osBridge.searchFiles('alpha')
    const paths = ranked.map((h) => h.path)
    expect(paths).not.toContain(ignoredNm)
    expect(paths).not.toContain(ignoredGit)

    const directIdx = paths.indexOf(directFile)
    const nestedSummaryIdx = paths.indexOf(nestedFile)
    expect(directIdx).toBeGreaterThanOrEqual(0)
    expect(nestedSummaryIdx).toBeGreaterThanOrEqual(0)
    expect(directIdx).toBeLessThan(nestedSummaryIdx)

    await ctx.fiber.dispose()
  })
})

describe('OSBridgeService tiling Win hotkeys startup state', () => {
  it('applies enableTilingWin immediately on startAltTabHook and disables cleanly', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-tiling-hook-'))
    tempDirs.push(dir)

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    expect(osBridge.isTilingWinHotkeysEnabled()).toBe(false)
    osBridge.startAltTabHook(path.join(dir, 'missing-hook.exe'), () => undefined, {
      pauseAltTab: false,
      pauseWinD: false,
      enableTilingWin: true,
    })
    expect(osBridge.isTilingWinHotkeysEnabled()).toBe(true)

    osBridge.setTilingWinHotkeysEnabled(false)
    expect(osBridge.isTilingWinHotkeysEnabled()).toBe(false)

    osBridge.stopAltTabHook()
    await ctx.fiber.dispose()
  })
})

describe('Focus border DIP conversion and OSBridge frame probe', () => {
  it('scales physical rects by DPI factor, clamps to display bounds, and rejects off-monitor or tiny windows', () => {
    const display = { x: 0, y: 0, w: 2560, h: 1440 }
    // 150% DPI 下的常规窗口
    expect(computeFocusBorderDipRect({ x: 150, y: 90, w: 1200, h: 900 }, display, 1.5)).toEqual({
      x: 100,
      y: 60,
      w: 800,
      h: 600,
    })
    // 左侧/顶部部分越界的窗口会被干净地钳制在主屏内
    expect(computeFocusBorderDipRect({ x: -15, y: -15, w: 915, h: 615 }, display, 1.5)).toEqual({
      x: 0,
      y: 0,
      w: 600,
      h: 400,
    })
    // 完全移出显示器的窗口返回 null
    expect(computeFocusBorderDipRect({ x: 4000, y: 100, w: 900, h: 600 }, display, 1.5)).toBeNull()
    // 过小窗口返回 null
    expect(computeFocusBorderDipRect({ x: 100, y: 100, w: 60, h: 40 }, display, 1.5)).toBeNull()
  })

  it('aligns coordinates relative to overlayWindow physical origin when AppBar clamps y to 40 DIP', () => {
    const display = { x: 0, y: 0, w: 2560, h: 1440 }
    // 窗口可见边框起始于 y=70.5px（150% DPI 下约 47 DIP）
    const winPx = { x: 15, y: 71, w: 1200, h: 900 }

    // 未钳制叠加层位于 y=0px -> rect.y=47, topClipDip=40
    expect(
      computeFocusBorderOverlayLayout(winPx, display, { x: 0, y: 0, w: 3840, h: 2160 }, 1.5, 40)
    ).toEqual({
      rect: { x: 10, y: 47, w: 800, h: 600 },
      topClipDip: 40,
    })

    // 被 AppBar 钳制到 y=60px（150% DPI 下为 40 DIP）的叠加层 -> rect.y=7, topClipDip=0
    expect(
      computeFocusBorderOverlayLayout(winPx, display, { x: 0, y: 60, w: 3840, h: 2100 }, 1.5, 40)
    ).toEqual({
      rect: { x: 10, y: 7, w: 800, h: 600 },
      topClipDip: 0,
    })
  })

  it('safely calls OSBridgeService.getFocusedWindowFrame without throwing', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-focus-frame-'))
    tempDirs.push(dir)

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    const frame = osBridge.getFocusedWindowFrame()
    if (frame !== null) {
      expect(typeof frame.hwnd).toBe('string')
      expect(frame.rectPx.w).toBeGreaterThanOrEqual(80)
      expect(frame.rectPx.h).toBeGreaterThanOrEqual(60)
      expect(typeof frame.isMaximized).toBe('boolean')
    }

    await ctx.fiber.dispose()
  })
})

describe('OSBridgeService.getAppIcons', () => {
  it('returns {} for empty input, resolves .lnk and system targets, caches results, and backfills scanApplications', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-app-icons-'))
    tempDirs.push(dir)

    const fakeExe = path.join(dir, 'MyApp.exe')
    const fakeLnk = path.join(dir, 'MyApp.lnk')
    await fsp.writeFile(fakeExe, '', 'utf8')
    await fsp.writeFile(fakeLnk, '', 'utf8')

    const getFileIcon = vi.fn(async (p: string) => ({
      isEmpty: () => false,
      toDataURL: () => `data:image/png;base64,${Buffer.from(p).toString('base64')}`,
    }))
    const readShortcutLink = vi.fn(() => ({ target: fakeExe, icon: '', iconIndex: 0 }))

    const nativeCoreExe = path.resolve(__dirname, '..', 'out', 'native', 'sa-native-core.exe')
    const hasLiveCore = process.platform === 'win32' && fs.existsSync(nativeCoreExe)
    const transport = hasLiveCore
      ? new NamedPipeTransport({
          binaryPath: nativeCoreExe,
          userdataDir: path.join(dir, 'userdata'),
          electronPid: process.pid,
          disableShellTakeover: true,
          disableHooks: true,
          autoRestart: false,
        })
      : undefined
    if (transport) await transport.connect()

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
      disableWin32Mutations: true,
      ...(transport ? { nativeTransport: transport } : {}),
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx, {
      app: { getFileIcon } as unknown as Electron.App,
      shell: { readShortcutLink } as unknown as Electron.Shell,
    })

    expect(await osBridge.getAppIcons([])).toEqual({})

    const targets = process.platform === 'win32' ? [fakeLnk, 'notepad.exe'] : [fakeExe]
    const first = await osBridge.getAppIcons(targets)
    expect(first[targets[0]]).toMatch(/^data:image\/png;base64,/)
    if (process.platform === 'win32') {
      expect(readShortcutLink).toHaveBeenCalledWith(fakeLnk)
      expect(getFileIcon).toHaveBeenCalledWith(fakeExe, { size: 'normal' })
      expect(first['notepad.exe']).toMatch(/^data:image\/png;base64,/)
      if (hasLiveCore) {
        const png = Buffer.from(first['notepad.exe'].slice('data:image/png;base64,'.length), 'base64')
        expect(png.readUInt32BE(16)).toBe(64)
        expect(png.readUInt32BE(20)).toBe(64)
      }
    }

    const callsAfterFirst = getFileIcon.mock.calls.length
    const second = await osBridge.getAppIcons(targets)
    expect(second).toEqual(first)
    expect(getFileIcon.mock.calls.length).toBe(callsAfterFirst)

    if (process.platform === 'win32') {
      const apps = await osBridge.scanApplications()
      const notepad = apps.find((a) => a.path === 'notepad.exe')
      expect(notepad?.icon).toBe(first['notepad.exe'])
    }

    if (transport) await transport.shutdown(1500)
    await ctx.fiber.dispose()
  })

  it('resolves a full 28-icon page, skips UNC paths, deduplicates in-flight requests, caches misses, and times out hung calls', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-app-icons-batch-'))
    tempDirs.push(dir)

    const files = Array.from({ length: 28 }, (_, i) => path.join(dir, `App${i}.exe`))
    await Promise.all(files.map((f) => fsp.writeFile(f, '', 'utf8')))
    const slowExe = path.join(dir, 'Slow.exe')
    const failExe = path.join(dir, 'Fail.exe')
    const dedupExe = path.join(dir, 'Dedup.exe')
    await Promise.all([
      fsp.writeFile(slowExe, '', 'utf8'),
      fsp.writeFile(failExe, '', 'utf8'),
      fsp.writeFile(dedupExe, '', 'utf8'),
    ])
    const uncPath = '\\\\nonexistent-host\\share\\Remote.exe'

    const getFileIcon = vi.fn(async (p: string) => {
      if (p === slowExe) {
        return new Promise<{ isEmpty: () => boolean; toDataURL: () => string }>(() => undefined)
      }
      if (p === failExe) {
        return { isEmpty: () => true, toDataURL: () => '' }
      }
      if (p === dedupExe) {
        await new Promise((r) => setTimeout(r, 20))
      }
      return {
        isEmpty: () => false,
        toDataURL: () => `data:image/png;base64,${Buffer.from(p).toString('base64')}`,
      }
    })

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx, {
      app: { getFileIcon } as unknown as Electron.App,
    })

    const batch = await osBridge.getAppIcons(files)
    expect(Object.keys(batch)).toHaveLength(28)
    for (const f of files) {
      expect(batch[f]).toMatch(/^data:image\/png;base64,/)
    }

    const callsBeforeUnc = getFileIcon.mock.calls.length
    expect(await osBridge.getAppIcons([uncPath])).toEqual({})
    expect(getFileIcon.mock.calls.length).toBe(callsBeforeUnc)

    // In-flight dedup across concurrent calls
    const [d1, d2] = await Promise.all([
      osBridge.getAppIcons([dedupExe]),
      osBridge.getAppIcons([dedupExe]),
    ])
    expect(d1[dedupExe]).toBe(d2[dedupExe])
    expect(getFileIcon.mock.calls.filter(([p]) => p === dedupExe)).toHaveLength(1)

    // Negative caching on empty icon result
    expect(await osBridge.getAppIcons([failExe])).toEqual({})
    expect(await osBridge.getAppIcons([failExe])).toEqual({})
    expect(getFileIcon.mock.calls.filter(([p]) => p === failExe)).toHaveLength(1)

    // Hung getFileIcon times out cleanly while healthy target resolves
    const goodExe = files[0]
    const mixed = await osBridge.getAppIcons([slowExe, goodExe])
    expect(mixed[slowExe]).toBeUndefined()
    expect(mixed[goodExe]).toMatch(/^data:image\/png;base64,/)

    await ctx.fiber.dispose()
  })
})
