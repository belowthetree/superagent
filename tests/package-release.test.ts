import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  NO_NATIVE_COMPILER_WARNING,
  buildNativeBinaries,
  discoverVcvarsallPaths,
  parseCmdSetOutput,
  resolveNativeCompiler,
  resolveVcvarsArch,
} from '../scripts/build-native-hook.mjs'

interface ReleaseArgs {
  includeVersion: boolean
  bundleName: string | null
}

interface ResolveBundleNameOptions {
  version?: string
  platform?: NodeJS.Platform
  arch?: string
  includeVersion?: boolean
  bundleName?: string | null
}

interface PackageReleaseModule {
  parseReleaseArgs: (argv?: string[]) => ReleaseArgs
  resolveBundleName: (options?: ResolveBundleNameOptions) => string
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function loadPackageReleaseModule(): Promise<PackageReleaseModule> {
  const spec = '../scripts/package-release.mjs'
  return (await import(spec)) as PackageReleaseModule
}

describe('package-release naming and build.bat integration', () => {
  it('parses release CLI arguments', async () => {
    const { parseReleaseArgs } = await loadPackageReleaseModule()

    expect(parseReleaseArgs([])).toEqual({ includeVersion: true, bundleName: null })
    expect(parseReleaseArgs(['--no-version'])).toEqual({ includeVersion: false, bundleName: null })
    expect(parseReleaseArgs(['--bundle-name', 'superagent-portable'])).toEqual({
      includeVersion: true,
      bundleName: 'superagent-portable',
    })
    expect(parseReleaseArgs(['--bundle-name=superagent-portable'])).toEqual({
      includeVersion: true,
      bundleName: 'superagent-portable',
    })

    expect(() => parseReleaseArgs(['--unknown'])).toThrow(/Unknown argument/)
    expect(() => parseReleaseArgs(['--bundle-name'])).toThrow(/bundle-name/)
    expect(() => parseReleaseArgs(['--bundle-name='])).toThrow(/bundle-name/)
    expect(() => parseReleaseArgs(['--bundle-name', '--no-version'])).toThrow(/bundle-name/)
  })

  it('resolves versioned, fixed, and custom bundle names', async () => {
    const { resolveBundleName } = await loadPackageReleaseModule()

    expect(resolveBundleName({ version: '0.8.0', platform: 'win32', arch: 'x64' })).toBe(
      'superagent-0.8.0-win-x64'
    )
    expect(resolveBundleName({ version: '0.8.0', platform: 'darwin', arch: 'arm64' })).toBe(
      'superagent-0.8.0-mac-arm64'
    )
    expect(resolveBundleName({ version: '0.8.0', platform: 'linux', arch: 'x64' })).toBe(
      'superagent-0.8.0-linux-x64'
    )

    expect(
      resolveBundleName({ version: '0.8.0', platform: 'win32', arch: 'x64', includeVersion: false })
    ).toBe('superagent-win-x64')
    expect(
      resolveBundleName({
        version: '9.9.9',
        platform: 'win32',
        arch: 'arm64',
        includeVersion: false,
      })
    ).toBe('superagent-win-arm64')
    expect(
      resolveBundleName({
        version: '0.8.0',
        platform: 'darwin',
        arch: 'arm64',
        includeVersion: false,
      })
    ).toBe('superagent-mac-arm64')
    expect(
      resolveBundleName({
        version: '0.8.0',
        platform: 'linux',
        arch: 'x64',
        includeVersion: false,
      })
    ).toBe('superagent-linux-x64')

    expect(
      resolveBundleName({
        version: '0.8.0',
        platform: 'win32',
        arch: 'x64',
        bundleName: 'superagent-portable',
      })
    ).toBe('superagent-portable')

    for (const invalidName of ['../escape', 'bad/name', 'bad:name', '.']) {
      expect(() =>
        resolveBundleName({
          version: '0.8.0',
          platform: 'win32',
          arch: 'x64',
          bundleName: invalidName,
        })
      ).toThrow(/Invalid bundle name/)
    }
  })

  it('configures build.bat with a fixed name while keeping release workflow versioned', async () => {
    const buildBat = await fs.readFile(path.join(repoRoot, 'build.bat'), 'utf8')
    const releaseWorkflow = await fs.readFile(
      path.join(repoRoot, '.github', 'workflows', 'release.yml'),
      'utf8'
    )

    expect(buildBat).toContain('node "scripts\\package-release.mjs" --no-version')
    expect(buildBat).toContain("node -p \"'superagent-win-'+process.arch\"")
    expect(buildBat).not.toContain('p.version')
    expect(buildBat).toContain('dist\\superagent-win-^<arch^>\\')
    expect(buildBat).toContain('set "EXTRACT_ZIP=1"')
    expect(buildBat).toContain('if /i "%~1"=="--extract"')
    expect(buildBat).toContain('if /i "%~1"=="--no-extract"')
    expect(buildBat).toContain('node "scripts\\build-native-hook.mjs" --check-compiler')
    expect(buildBat).not.toContain('call :require_tool gcc')

    expect(releaseWorkflow).toContain('run: node scripts/package-release.mjs')
    expect(releaseWorkflow).not.toContain('--no-version')
  })

  it('runs cargo-deny license check on Linux with valid action inputs in release workflow', async () => {
    const releaseWorkflow = await fs.readFile(
      path.join(repoRoot, '.github', 'workflows', 'release.yml'),
      'utf8'
    )
    const stepMatch = releaseWorkflow.match(
      /- name: Check Rust license policy \(cargo-deny\)[\s\S]*?(?=\n\s*- name:|\n\s{2}[a-z]|$)/
    )
    expect(stepMatch, 'cargo-deny step should exist in release.yml').not.toBeNull()
    const stepBlock = stepMatch![0]

    expect(stepBlock).toContain("if: runner.os == 'Linux'")
    expect(stepBlock).toContain('uses: EmbarkStudios/cargo-deny-action@v2')
    expect(stepBlock).toContain('manifest-path: native/Cargo.toml')
    expect(stepBlock).toContain('arguments: --all-features --config native/deny.toml')
    expect(stepBlock).toContain('command: check')
    expect(stepBlock).toContain('command-arguments: licenses')
    expect(stepBlock).not.toMatch(/^\s+config:/m)
  })

  it('prefers gcc, falls back to MSVC (active env or vcvarsall.bat), and warns when neither is installed', async () => {
    expect(resolveVcvarsArch('x64')).toBe('x64')
    expect(resolveVcvarsArch('arm64')).toBe('arm64')
    expect(resolveVcvarsArch('ia32')).toBe('x86')
    expect(parseCmdSetOutput('=C:=C:\\\r\nPath=C:\\MSVC\\bin;C:\\Windows\r\nINCLUDE=C:\\SDK\\include\r\n')).toEqual({
      Path: 'C:\\MSVC\\bin;C:\\Windows',
      INCLUDE: 'C:\\SDK\\include',
    })

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-native-tc-'))
    try {
      const mingwBin = path.join(tmp, 'mingw', 'bin')
      const msvcBin = path.join(tmp, 'msvc', 'bin')
      const sdkBin = path.join(tmp, 'sdk', 'bin')
      const vsVcvarsDir = path.join(
        tmp,
        'vsroot',
        '2022',
        'BuildTools',
        'VC',
        'Auxiliary',
        'Build'
      )
      for (const dir of [mingwBin, msvcBin, sdkBin, vsVcvarsDir]) {
        fsSync.mkdirSync(dir, { recursive: true })
      }
      const fakeGcc = path.join(mingwBin, process.platform === 'win32' ? 'gcc.exe' : 'gcc')
      const fakeWindres = path.join(
        mingwBin,
        process.platform === 'win32' ? 'windres.exe' : 'windres'
      )
      const fakeCl = path.join(msvcBin, process.platform === 'win32' ? 'cl.exe' : 'cl')
      const fakeRc = path.join(sdkBin, process.platform === 'win32' ? 'rc.exe' : 'rc')
      const fakeVcvars = path.join(vsVcvarsDir, 'vcvarsall.bat')
      for (const f of [fakeGcc, fakeWindres, fakeCl, fakeRc, fakeVcvars]) {
        fsSync.writeFileSync(f, '')
      }

      // 1) gcc available -> prefers gcc over MSVC
      const pickedGcc = resolveNativeCompiler({
        env: {
          Path: `${mingwBin};${msvcBin}`,
          INCLUDE: 'C:\\inc',
          LIB: 'C:\\lib',
        },
        includeSystemVswhere: false,
        includeSystemDirs: false,
        verifyGcc: () => true,
        verifyCl: () => true,
      })
      expect(pickedGcc.kind).toBe('gcc')
      if (pickedGcc.kind === 'gcc') {
        expect(path.resolve(pickedGcc.gccPath)).toBe(path.resolve(fakeGcc))
        expect(path.resolve(pickedGcc.windresPath!)).toBe(path.resolve(fakeWindres))
      }

      // 2) gcc absent, active Developer Command Prompt env has cl.exe + INCLUDE + LIB -> uses MSVC directly
      const pickedDirectMsvc = resolveNativeCompiler({
        env: {
          Path: `${msvcBin};${sdkBin}`,
          INCLUDE: 'C:\\inc',
          LIB: 'C:\\lib',
        },
        includeSystemVswhere: false,
        includeSystemDirs: false,
        verifyCl: () => true,
      })
      expect(pickedDirectMsvc).toMatchObject({
        kind: 'msvc',
        source: 'env',
      })

      // 3) gcc absent & cl.exe not in PATH -> discovers vcvarsall.bat and loads MSVC toolchain
      const discoveredVcvars = discoverVcvarsallPaths(
        {},
        {
          includeSystemVswhere: false,
          includeSystemDirs: false,
          vsSearchRoots: [path.join(tmp, 'vsroot')],
        }
      )
      expect(discoveredVcvars.map((p) => path.resolve(p))).toEqual([path.resolve(fakeVcvars)])

      const pickedVcvarsMsvc = resolveNativeCompiler({
        env: { Path: '' },
        arch: 'x64',
        includeSystemVswhere: false,
        includeSystemDirs: false,
        vsSearchRoots: [path.join(tmp, 'vsroot')],
        loadVcvarsEnv: (vcvarsPath, vcvarsArch) => {
          expect(path.resolve(vcvarsPath)).toBe(path.resolve(fakeVcvars))
          expect(vcvarsArch).toBe('x64')
          return {
            clPath: fakeCl,
            rcPath: fakeRc,
            env: { Path: `${msvcBin};${sdkBin}`, INCLUDE: 'C:\\inc', LIB: 'C:\\lib' },
          }
        },
      })
      expect(pickedVcvarsMsvc).toMatchObject({
        kind: 'msvc',
        source: 'vcvarsall',
        clPath: fakeCl,
        rcPath: fakeRc,
      })

      // 4) neither gcc nor MSVC installed -> emits warning and resolves cleanly without throwing
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const resNone = await buildNativeBinaries({
          platform: 'win32',
          env: { Path: '' },
          gccPath: null,
          clPath: null,
          includeSystemVswhere: false,
          includeSystemDirs: false,
          outDir: path.join(tmp, 'out-none'),
        })
        expect(resNone).toEqual({
          compiler: 'none',
          builtKeyHook: false,
          builtLauncher: false,
        })
        expect(warnSpy).toHaveBeenCalledWith(NO_NATIVE_COMPILER_WARNING)
      } finally {
        warnSpy.mockRestore()
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
  })

  it('detaches working directory in win-launcher.c for normal launches while preserving runAsNode cwd', async () => {
    const launcherSrc = await fs.readFile(
      path.join(repoRoot, 'packages', 'host-kernel', 'native', 'win-launcher.c'),
      'utf8'
    )
    expect(launcherSrc).toContain('resolve_safe_working_dir')
    expect(launcherSrc).toContain('SetCurrentDirectoryW(safeWorkDir)')
    expect(launcherSrc).toContain('launch_runtime(runtimeExe, cmdLine, safeWorkDir,')
    expect(launcherSrc).toContain('launch_runtime(runtimeExe, retryCmd, safeWorkDir,')
    expect(launcherSrc).toContain('launch_runtime(runtimeExe, cmdLine, NULL, INFINITE, FALSE,')
    expect(launcherSrc).toContain('workingDir,')
  })
})
