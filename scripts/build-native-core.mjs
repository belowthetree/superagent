import { existsSync, readdirSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  discoverVcvarsallPaths,
  parseCmdSetOutput,
  resolveVcvarsArch,
} from './build-native-hook.mjs'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const defaultManifestPath = path.join(rootDir, 'native', 'Cargo.toml')
const defaultOutDir = path.join(rootDir, 'out', 'native')

export const NO_RUST_TOOLCHAIN_WARNING =
  '[native-core] Warning: 未检测到 Rust 工具链（cargo / rustc），已跳过 sa-native-core.exe 编译。如需启用 Rust 原生底座，请安装 Rust（x86_64-pc-windows-msvc）与 MSVC Build Tools。'

function getEnvCaseInsensitive(env, targetKey) {
  const lower = targetKey.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && env[key]) {
      return env[key]
    }
  }
  return ''
}

function setEnvCaseInsensitive(env, key, value) {
  const lower = key.toLowerCase()
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === lower) {
      env[existing] = value
      return
    }
  }
  env[key] = value
}

export function resolveRustTargetTriple(arch = process.arch) {
  if (arch === 'arm64') return 'aarch64-pc-windows-msvc'
  if (arch === 'ia32') return 'i686-pc-windows-msvc'
  return 'x86_64-pc-windows-msvc'
}

export function linkerEnvVarForTarget(targetTriple) {
  return `CARGO_TARGET_${targetTriple.toUpperCase().replace(/-/g, '_')}_LINKER`
}

/**
 * Strip MSYS2 / MinGW / Git-usr-bin directories from PATH so MinGW's `link.exe`
 * cannot hijack MSVC `link.exe` during `cargo build --target *-pc-windows-msvc`.
 */
export function filterMsysFromPath(rawPath, delimiter = path.delimiter) {
  if (!rawPath) return ''
  const blocked = [
    /[\\/]msys(?:32|64)[\\/]/i,
    /[\\/]mingw(?:32|64)?[\\/]/i,
    /[\\/]git[\\/]usr[\\/]bin(?:[\\/]|$)/i,
    /[\\/]usr[\\/]bin(?:[\\/]|$)/i,
  ]
  return rawPath
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry) return false
      const normalized = entry.replace(/^"(.*)"$/, '$1')
      return !blocked.some((re) => re.test(normalized))
    })
    .join(delimiter)
}

function findCargoBinary(env = process.env) {
  const rawPath = getEnvCaseInsensitive(env, 'Path')
  const cargoName = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    const candidate = path.join(dir, cargoName)
    if (existsSync(candidate)) return candidate
  }
  const cargoHome = getEnvCaseInsensitive(env, 'CARGO_HOME') || path.join(os.homedir(), '.cargo')
  const homeBin = path.join(cargoHome, 'bin', cargoName)
  if (existsSync(homeBin)) return homeBin
  return null
}

/**
 * Locate authentic MSVC `link.exe` via env, `vswhere.exe`, or standard Visual Studio directories.
 */
export function discoverMsvcLinkExe(env = process.env, arch = process.arch, options = {}) {
  const hostSub = 'Hostx64'
  const targetSub = arch === 'arm64' ? 'arm64' : arch === 'ia32' ? 'x86' : 'x64'
  const seen = new Set()
  const candidates = []

  const pushIfExists = (p) => {
    if (!p) return
    const norm = path.resolve(p).toLowerCase()
    if (seen.has(norm)) return
    if (existsSync(p)) {
      seen.add(norm)
      candidates.push(p)
    }
  }

  const scanVsRoot = (vsInstallDir) => {
    const toolsRoot = path.join(vsInstallDir, 'VC', 'Tools', 'MSVC')
    if (!existsSync(toolsRoot)) return
    let versions = []
    try {
      versions = readdirSync(toolsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse()
    } catch {
      return
    }
    for (const ver of versions) {
      pushIfExists(path.join(toolsRoot, ver, 'bin', hostSub, targetSub, 'link.exe'))
      if (targetSub !== 'x64') {
        pushIfExists(path.join(toolsRoot, ver, 'bin', hostSub, 'x64', 'link.exe'))
      }
    }
  }

  // 1. From already loaded VCINSTALLDIR / VSINSTALLDIR
  const vcInstallDir = getEnvCaseInsensitive(env, 'VCINSTALLDIR')
  if (vcInstallDir) {
    scanVsRoot(path.resolve(vcInstallDir, '..'))
  }
  const vsInstallDir = getEnvCaseInsensitive(env, 'VSINSTALLDIR')
  if (vsInstallDir) {
    scanVsRoot(vsInstallDir)
  }

  // 2. From vswhere.exe
  const pf86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)'
  const pf = getEnvCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files'
  const includeSystemVswhere = options.includeSystemVswhere ?? true
  if (includeSystemVswhere) {
    for (const vswhere of [
      path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
      path.join(pf, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
    ]) {
      if (!existsSync(vswhere)) continue
      try {
        const res = spawnSync(
          vswhere,
          [
            '-latest',
            '-products',
            '*',
            '-requires',
            'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
            '-property',
            'installationPath',
          ],
          { encoding: 'utf8', windowsHide: true, timeout: 5000 }
        )
        if (res.status === 0 && res.stdout) {
          for (const line of res.stdout.split(/\r?\n/)) {
            const dir = line.trim()
            if (dir) scanVsRoot(dir)
          }
        }
      } catch {
        // ignore vswhere failure
      }
    }
  }

  // 3. Standard VS install directories
  for (const root of options.vsSearchRoots ?? [
    path.join(pf, 'Microsoft Visual Studio'),
    path.join(pf86, 'Microsoft Visual Studio'),
  ]) {
    if (!existsSync(root)) continue
    for (const year of ['2026', '2022', '2019', '2017']) {
      for (const edition of ['BuildTools', 'Community', 'Professional', 'Enterprise', 'Preview']) {
        scanVsRoot(path.join(root, year, edition))
      }
    }
  }

  return candidates[0] ?? null
}

function loadVcvarsEnv(vcvarsPath, vcvarsArch, baseEnv) {
  const comSpec = getEnvCaseInsensitive(baseEnv, 'ComSpec') || 'cmd.exe'
  const cmdLine = `chcp 65001 >nul 2>&1 && "${vcvarsPath}" ${vcvarsArch} >nul 2>&1 && set`
  const res = spawnSync(comSpec, ['/d', '/s', '/c', `"${cmdLine}"`], {
    env: baseEnv,
    encoding: 'utf8',
    windowsVerbatimArguments: true,
    windowsHide: true,
    timeout: 25000,
  })
  if (res.error || res.status !== 0 || !res.stdout) return null
  return parseCmdSetOutput(res.stdout)
}

export async function buildNativeCore(options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const env = { ...(options.env ?? process.env) }
  const manifestPath = options.manifestPath ?? defaultManifestPath
  const outDir = options.outDir ?? defaultOutDir
  const strict = options.strict ?? process.env.CI === 'true'

  if (platform !== 'win32') {
    console.log('[native-core] Non-Windows platform detected; skipping sa-native-core.exe build.')
    return { skipped: true, reason: 'non-windows' }
  }

  const cargoBin = findCargoBinary(env)
  if (!cargoBin) {
    console.warn(NO_RUST_TOOLCHAIN_WARNING)
    if (strict) {
      throw new Error('Rust cargo toolchain is required in CI / --strict mode to build sa-native-core.exe')
    }
    return { skipped: true, reason: 'no-cargo' }
  }

  if (!existsSync(manifestPath)) {
    console.warn(`[native-core] Warning: missing manifest ${manifestPath}; skipping.`)
    return { skipped: true, reason: 'no-manifest' }
  }

  const targetTriple = resolveRustTargetTriple(arch)
  let buildEnv = { ...env }

  // Load MSVC environment (LIB / INCLUDE) if not already initialized.
  if (!getEnvCaseInsensitive(buildEnv, 'LIB') || !getEnvCaseInsensitive(buildEnv, 'INCLUDE')) {
    const vcvarsArch = resolveVcvarsArch(arch)
    for (const vcvarsPath of discoverVcvarsallPaths(buildEnv)) {
      const msvcEnv = loadVcvarsEnv(vcvarsPath, vcvarsArch, buildEnv)
      if (msvcEnv && getEnvCaseInsensitive(msvcEnv, 'LIB')) {
        buildEnv = msvcEnv
        break
      }
    }
  }

  const linkExe = discoverMsvcLinkExe(buildEnv, arch)
  const sanitizedPath = filterMsysFromPath(getEnvCaseInsensitive(buildEnv, 'Path'), ';')
  setEnvCaseInsensitive(buildEnv, 'Path', sanitizedPath)
  if (linkExe) {
    buildEnv[linkerEnvVarForTarget(targetTriple)] = linkExe
    console.log(`[native-core] Using MSVC linker: ${linkExe}`)
  } else {
    console.warn('[native-core] Warning: could not explicitly locate MSVC link.exe; relying on sanitized PATH.')
  }

  // Ensure cargo bin directory is in PATH in case rustc is invoked next to cargo.
  const cargoBinDir = path.dirname(cargoBin)
  const curPath = getEnvCaseInsensitive(buildEnv, 'Path')
  if (!curPath.toLowerCase().includes(cargoBinDir.toLowerCase())) {
    setEnvCaseInsensitive(buildEnv, 'Path', `${cargoBinDir};${curPath}`)
  }

  console.log(`[native-core] Building sa-native-core.exe (${targetTriple}, profile=release-daemon)...`)
  try {
    await execFileAsync(
      cargoBin,
      [
        'build',
        '--manifest-path',
        manifestPath,
        '--profile',
        'release-daemon',
        '-p',
        'sa-daemon',
        '--target',
        targetTriple,
      ],
      {
        env: buildEnv,
        cwd: rootDir,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      }
    )
  } catch (err) {
    console.warn(
      '[native-core] Warning: failed to build sa-native-core.exe:',
      err?.stderr || (err instanceof Error ? err.message : String(err))
    )
    if (strict) throw err
    return { skipped: true, reason: 'build-failed', error: err }
  }

  console.log(`[native-core] Building sa-inproc-shim.node (${targetTriple}, profile=release, panic=unwind)...`)
  try {
    await execFileAsync(
      cargoBin,
      [
        'build',
        '--manifest-path',
        manifestPath,
        '--release',
        '-p',
        'sa-inproc-shim',
        '--target',
        targetTriple,
      ],
      {
        env: buildEnv,
        cwd: rootDir,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      }
    )
  } catch (err) {
    console.warn(
      '[native-core] Warning: failed to build sa-inproc-shim.node:',
      err?.stderr || (err instanceof Error ? err.message : String(err))
    )
    if (strict) throw err
    return { skipped: true, reason: 'build-failed', error: err }
  }

  const nativeDir = path.dirname(manifestPath)
  const builtExe = path.join(nativeDir, 'target', targetTriple, 'release-daemon', 'sa-native-core.exe')
  if (!existsSync(builtExe)) {
    throw new Error(`Expected built binary not found at ${builtExe}`)
  }
  const builtShim = path.join(nativeDir, 'target', targetTriple, 'release', 'sa_inproc_shim.dll')
  if (!existsSync(builtShim)) {
    throw new Error(`Expected built in-process shim not found at ${builtShim}`)
  }
  await fs.mkdir(outDir, { recursive: true })
  const destExe = path.join(outDir, 'sa-native-core.exe')
  const destShim = path.join(outDir, 'sa-inproc-shim.node')
  for (const [src, dest] of [
    [builtExe, destExe],
    [builtShim, destShim],
  ]) {
    try {
      await fs.copyFile(src, dest)
    } catch (err) {
      const code = err?.code
      if (code === 'EBUSY' || code === 'EPERM') {
        throw new Error(
          `无法覆盖 ${dest}（${code}）：文件正被占用。请先退出运行中的 superagent.exe / sa-native-core.exe 及残留 --watch 守卫进程后重试。`
        )
      }
      throw err
    }
    console.log(`[native-core] Wrote ${dest}`)
  }
  return { skipped: false, outExe: destExe, outShim: destShim, targetTriple, linkExe }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectEntry) {
  if (process.argv.includes('--check-compiler')) {
    if (process.platform !== 'win32') {
      console.log('[native-core] 非 Windows 平台，跳过 Rust 原生底座检查。')
      process.exit(0)
    }
    const cargo = findCargoBinary()
    const linkExe = discoverMsvcLinkExe(process.env, process.arch)
    if (cargo && linkExe) {
      console.log(`[native-core] 检测到 Rust 工具链: ${cargo} | MSVC link.exe: ${linkExe}`)
    } else if (cargo) {
      console.log(`[native-core] 检测到 cargo: ${cargo}，但未显式定位到 MSVC link.exe（可能影响编译）。`)
    } else {
      console.log('[警告] 未检测到 Rust cargo 工具链，将跳过 sa-native-core.exe 编译。')
    }
    process.exit(0)
  }
  await buildNativeCore({
    strict: process.argv.includes('--strict') || process.env.CI === 'true',
  })
}
