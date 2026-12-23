import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { evaluateSpotlightMath } from '@superagent/shared'
import {
  IpcGatewayService,
  OSBridgeService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'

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
