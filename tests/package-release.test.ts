import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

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

    expect(releaseWorkflow).toContain('run: node scripts/package-release.mjs')
    expect(releaseWorkflow).not.toContain('--no-version')
  })
})
