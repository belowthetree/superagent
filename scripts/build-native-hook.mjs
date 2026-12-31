import { existsSync, readdirSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const defaultKeyHookSrc = path.join(rootDir, 'packages', 'host-kernel', 'native', 'key-hook.c')
const defaultLauncherSrc = path.join(rootDir, 'packages', 'host-kernel', 'native', 'win-launcher.c')
const defaultShellContextSrc = path.join(rootDir, 'packages', 'host-kernel', 'native', 'shell-context.c')
const defaultTrayBridgeSrc = path.join(rootDir, 'packages', 'host-kernel', 'native', 'tray-bridge.c')
const defaultOutDir = path.join(rootDir, 'out', 'native')
const defaultIconPath = path.join(rootDir, 'assets', 'chuan-oracle.ico')

export const NO_NATIVE_COMPILER_WARNING =
  '[native-hook] Warning: 未检测到可用的 C 编译器（MinGW-w64 gcc 或 MSVC cl.exe），已跳过原生组件编译（sa-key-hook.exe / sa-win-launcher.exe）。请安装 MinGW-w64 gcc 或 Visual Studio C++ Build Tools 以启用全局快捷键钩子与原生启动器。'

function getEnvCaseInsensitive(env, targetKey) {
  const lower = targetKey.toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && env[key]) {
      return env[key]
    }
  }
  return ''
}

export function resolveVcvarsArch(arch = process.arch) {
  if (arch === 'arm64') return 'arm64'
  if (arch === 'ia32') return 'x86'
  return 'x64'
}

export function findExecutableInEnvPath(exeName, env = process.env, delimiter = ';') {
  const rawPath = getEnvCaseInsensitive(env, 'Path')
  if (!rawPath) return null
  const names =
    process.platform === 'win32' && !exeName.toLowerCase().endsWith('.exe')
      ? [`${exeName}.exe`, exeName]
      : [exeName]
  for (const rawDir of rawPath.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (existsSync(candidate)) {
        return candidate
      }
    }
  }
  return null
}

export function discoverVcvarsallPaths(env = process.env, options = {}) {
  const includeSystemVswhere = options.includeSystemVswhere ?? true
  const includeSystemDirs = options.includeSystemDirs ?? true
  const seen = new Set()
  const found = []

  const pushIfExists = (candidate) => {
    if (!candidate) return
    const trimmed = String(candidate).trim()
    if (!trimmed || !existsSync(trimmed)) return
    const key = path.resolve(trimmed).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    found.push(trimmed)
  }

  const vcInstallDir = getEnvCaseInsensitive(env, 'VCINSTALLDIR')
  if (vcInstallDir) {
    pushIfExists(path.join(vcInstallDir, 'Auxiliary', 'Build', 'vcvarsall.bat'))
  }
  const vsInstallDir = getEnvCaseInsensitive(env, 'VSINSTALLDIR')
  if (vsInstallDir) {
    pushIfExists(path.join(vsInstallDir, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat'))
  }

  const pf86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)'
  const pf = getEnvCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files'

  if (includeSystemVswhere) {
    const vswhereCandidates = [
      ...(options.vswherePaths ?? []),
      path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
      path.join(pf, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe'),
    ]
    for (const vswhere of vswhereCandidates) {
      if (!vswhere || !existsSync(vswhere)) continue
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
            if (dir) pushIfExists(path.join(dir, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat'))
          }
        }
      } catch {
        // ignore vswhere failure
      }
      try {
        const findRes = spawnSync(
          vswhere,
          ['-latest', '-products', '*', '-find', 'VC\\Auxiliary\\Build\\vcvarsall.bat'],
          { encoding: 'utf8', windowsHide: true, timeout: 5000 }
        )
        if (findRes.status === 0 && findRes.stdout) {
          for (const line of findRes.stdout.split(/\r?\n/)) {
            pushIfExists(line.trim())
          }
        }
      } catch {
        // ignore vswhere failure
      }
    }
  }

  const vsRoots = [
    ...(options.vsSearchRoots ?? []),
    ...(includeSystemDirs
      ? [
          path.join(pf, 'Microsoft Visual Studio'),
          path.join(pf86, 'Microsoft Visual Studio'),
        ]
      : []),
  ]

  const preferredYears = ['2026', '2022', '2019', '2017', '18', '17', '16', '15']
  const preferredEditions = ['BuildTools', 'Community', 'Professional', 'Enterprise', 'Preview']

  for (const vsRoot of vsRoots) {
    if (!vsRoot || !existsSync(vsRoot)) continue
    for (const year of preferredYears) {
      for (const edition of preferredEditions) {
        pushIfExists(path.join(vsRoot, year, edition, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat'))
      }
    }
    try {
      for (const yearEntry of readdirSync(vsRoot, { withFileTypes: true })) {
        if (!yearEntry.isDirectory() || yearEntry.name.toLowerCase() === 'installer') continue
        const yearDir = path.join(vsRoot, yearEntry.name)
        for (const edEntry of readdirSync(yearDir, { withFileTypes: true })) {
          if (!edEntry.isDirectory()) continue
          pushIfExists(
            path.join(yearDir, edEntry.name, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat')
          )
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }

  return found
}

export function parseCmdSetOutput(stdout) {
  const parsed = {}
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith('=')) continue
    const eqIdx = rawLine.indexOf('=')
    if (eqIdx <= 0) continue
    const key = rawLine.slice(0, eqIdx)
    const val = rawLine.slice(eqIdx + 1)
    parsed[key] = val
  }
  return parsed
}

function loadMsvcEnvFromVcvars(vcvarsPath, vcvarsArch, baseEnv) {
  const comSpec =
    getEnvCaseInsensitive(baseEnv, 'ComSpec') ||
    getEnvCaseInsensitive(process.env, 'ComSpec') ||
    'cmd.exe'
  const cmdLine = `chcp 65001 >nul 2>&1 && "${vcvarsPath}" ${vcvarsArch} >nul 2>&1 && set`
  const res = spawnSync(comSpec, ['/d', '/s', '/c', `"${cmdLine}"`], {
    env: baseEnv,
    encoding: 'utf8',
    windowsVerbatimArguments: true,
    windowsHide: true,
    timeout: 25000,
  })
  if (res.error || res.status !== 0 || !res.stdout) {
    return null
  }
  const msvcEnv = parseCmdSetOutput(res.stdout)
  const clPath = findExecutableInEnvPath('cl.exe', msvcEnv)
  if (!clPath) return null
  if (!getEnvCaseInsensitive(msvcEnv, 'INCLUDE') || !getEnvCaseInsensitive(msvcEnv, 'LIB')) {
    return null
  }
  return {
    clPath,
    rcPath: findExecutableInEnvPath('rc.exe', msvcEnv),
    env: msvcEnv,
  }
}

/**
 * Resolve Windows native C compiler toolchain in priority order:
 * 1) MinGW-w64 `gcc` in PATH
 * 2) MSVC `cl.exe` (active Developer Command Prompt env, `vswhere.exe`, or Visual Studio / Build Tools `vcvarsall.bat`)
 * 3) `{ kind: 'none' }` when neither is installed
 */
export function resolveNativeCompiler(options = {}) {
  const env = options.env ?? process.env
  const arch = options.arch ?? process.arch

  // 1. Prefer MinGW-w64 gcc when installed
  const gccPath =
    options.gccPath !== undefined ? options.gccPath : findExecutableInEnvPath('gcc.exe', env)
  if (gccPath) {
    const verifyGcc = options.verifyGcc
      ? options.verifyGcc(gccPath, env)
      : (() => {
          const res = spawnSync(gccPath, ['--version'], {
            env,
            windowsHide: true,
            timeout: 5000,
          })
          return !res.error && res.status === 0
        })()
    if (verifyGcc) {
      return {
        kind: 'gcc',
        gccPath,
        windresPath:
          options.windresPath !== undefined
            ? options.windresPath
            : findExecutableInEnvPath('windres.exe', env),
        env,
      }
    }
  }

  // 2. Fallback to MSVC cl.exe (already initialized in current shell environment)
  const directCl =
    options.clPath !== undefined ? options.clPath : findExecutableInEnvPath('cl.exe', env)
  if (
    directCl &&
    getEnvCaseInsensitive(env, 'INCLUDE') &&
    getEnvCaseInsensitive(env, 'LIB')
  ) {
    const verifyCl = options.verifyCl
      ? options.verifyCl(directCl, env)
      : (() => {
          const res = spawnSync(directCl, [], {
            env,
            windowsHide: true,
            timeout: 5000,
          })
          return !res.error && res.status === 0
        })()
    if (verifyCl) {
      return {
        kind: 'msvc',
        clPath: directCl,
        rcPath:
          options.rcPath !== undefined
            ? options.rcPath
            : findExecutableInEnvPath('rc.exe', env),
        env,
        source: 'env',
      }
    }
  }

  // 3. Fallback to MSVC via vcvarsall.bat (vswhere / standard Visual Studio & Build Tools directories)
  const vcvarsArch = resolveVcvarsArch(arch)
  const vcvarsCandidates = discoverVcvarsallPaths(env, options)
  const loadVcvars = options.loadVcvarsEnv ?? loadMsvcEnvFromVcvars
  for (const vcvarsPath of vcvarsCandidates) {
    const loaded = loadVcvars(vcvarsPath, vcvarsArch, env)
    if (loaded?.clPath) {
      return {
        kind: 'msvc',
        clPath: loaded.clPath,
        rcPath: loaded.rcPath ?? null,
        vcvarsPath,
        vcvarsArch,
        env: loaded.env,
        source: 'vcvarsall',
      }
    }
  }

  return { kind: 'none' }
}

async function compileKeyHookWithGcc(toolchain, { srcPath, outExe }) {
  await execFileAsync(
    toolchain.gccPath,
    [
      '-O2',
      '-Wall',
      '-static-libgcc',
      '-o',
      outExe,
      srcPath,
      '-luser32',
      '-lkernel32',
      '-lshell32',
      '-lole32',
      '-loleaut32',
      '-lgdi32',
    ],
    { env: toolchain.env, windowsHide: true }
  )
}

async function compileWinLauncherWithGcc(toolchain, { launcherSrc, launcherExe, outDir, appIconPath }) {
  const launcherRc = path.join(outDir, 'win-launcher.rc')
  const launcherRes = path.join(outDir, 'win-launcher.res.o')
  const extraObjs = []
  try {
    if (appIconPath && existsSync(appIconPath)) {
      if (toolchain.windresPath) {
        const iconForRc = appIconPath.replace(/\\/g, '/')
        await fs.writeFile(launcherRc, `1 ICON "${iconForRc}"\n`, 'utf8')
        try {
          await execFileAsync(toolchain.windresPath, ['-O', 'coff', '-i', launcherRc, '-o', launcherRes], {
            env: toolchain.env,
            windowsHide: true,
          })
          extraObjs.push(launcherRes)
        } catch (err) {
          console.warn(
            '[win-launcher] Warning: windres failed, building launcher without icon resource:',
            err instanceof Error ? err.message : String(err)
          )
        }
      } else {
        console.warn('[win-launcher] Warning: windres not found, building launcher without icon resource.')
      }
    }

    await execFileAsync(
      toolchain.gccPath,
      [
        '-O2',
        '-Wall',
        '-Wextra',
        '-mwindows',
        '-municode',
        '-static-libgcc',
        '-o',
        launcherExe,
        launcherSrc,
        ...extraObjs,
        '-luser32',
        '-lkernel32',
        '-lshell32',
        '-lole32',
        '-luuid',
      ],
      { env: toolchain.env, windowsHide: true }
    )
  } finally {
    await fs.rm(launcherRc, { force: true })
    await fs.rm(launcherRes, { force: true })
  }
}

async function compileKeyHookWithMsvc(toolchain, { srcPath, outExe, outDir }) {
  const objPath = path.join(outDir, 'key-hook.obj')
  try {
    await execFileAsync(
      toolchain.clPath,
      [
        '/nologo',
        '/O2',
        '/W3',
        '/utf-8',
        '/MT',
        '/D_CRT_SECURE_NO_WARNINGS',
        `/Fo${objPath}`,
        `/Fe${outExe}`,
        srcPath,
        'user32.lib',
        'kernel32.lib',
        'shell32.lib',
        'ole32.lib',
        'oleaut32.lib',
        'gdi32.lib',
        '/link',
        '/SUBSYSTEM:CONSOLE',
      ],
      { env: toolchain.env, cwd: outDir, windowsHide: true }
    )
  } finally {
    await fs.rm(objPath, { force: true })
  }
}

async function compileWinLauncherWithMsvc(toolchain, { launcherSrc, launcherExe, outDir, appIconPath }) {
  const launcherRc = path.join(outDir, 'win-launcher.rc')
  const launcherRes = path.join(outDir, 'win-launcher.res')
  const objPath = path.join(outDir, 'win-launcher.obj')
  const extraObjs = []
  try {
    if (appIconPath && existsSync(appIconPath)) {
      if (toolchain.rcPath) {
        const iconForRc = appIconPath.replace(/\\/g, '/')
        const utf16Rc = Buffer.from(`\uFEFF1 ICON "${iconForRc}"\r\n`, 'utf16le')
        await fs.writeFile(launcherRc, utf16Rc)
        try {
          await execFileAsync(toolchain.rcPath, ['/nologo', '/fo', launcherRes, launcherRc], {
            env: toolchain.env,
            cwd: outDir,
            windowsHide: true,
          })
          extraObjs.push(launcherRes)
        } catch (err) {
          console.warn(
            '[win-launcher] Warning: rc.exe failed, building launcher without icon resource:',
            err instanceof Error ? err.message : String(err)
          )
        }
      } else {
        console.warn('[win-launcher] Warning: rc.exe not found, building launcher without icon resource.')
      }
    }

    await execFileAsync(
      toolchain.clPath,
      [
        '/nologo',
        '/O2',
        '/W3',
        '/utf-8',
        '/MT',
        '/DUNICODE',
        '/D_UNICODE',
        '/D_CRT_SECURE_NO_WARNINGS',
        `/Fo${objPath}`,
        `/Fe${launcherExe}`,
        launcherSrc,
        ...extraObjs,
        'user32.lib',
        'kernel32.lib',
        'shell32.lib',
        'ole32.lib',
        'uuid.lib',
        '/link',
        '/SUBSYSTEM:WINDOWS',
      ],
      { env: toolchain.env, cwd: outDir, windowsHide: true }
    )
  } finally {
    await fs.rm(launcherRc, { force: true })
    await fs.rm(launcherRes, { force: true })
    await fs.rm(objPath, { force: true })
  }
}

async function compileShellContextWithGcc(toolchain, { shellContextSrc, shellContextExe }) {
  await execFileAsync(
    toolchain.gccPath,
    [
      '-O2',
      '-Wall',
      '-Wextra',
      '-mwindows',
      '-municode',
      '-static-libgcc',
      '-o',
      shellContextExe,
      shellContextSrc,
      '-luser32',
      '-lkernel32',
      '-lshell32',
      '-lole32',
      '-loleaut32',
      '-lgdi32',
    ],
    { env: toolchain.env, windowsHide: true }
  )
}

async function compileShellContextWithMsvc(toolchain, { shellContextSrc, shellContextExe, outDir }) {
  const objPath = path.join(outDir, 'shell-context.obj')
  try {
    await execFileAsync(
      toolchain.clPath,
      [
        '/nologo',
        '/O2',
        '/W3',
        '/utf-8',
        '/MT',
        '/DUNICODE',
        '/D_UNICODE',
        '/D_CRT_SECURE_NO_WARNINGS',
        `/Fo${objPath}`,
        `/Fe${shellContextExe}`,
        shellContextSrc,
        'user32.lib',
        'kernel32.lib',
        'shell32.lib',
        'ole32.lib',
        'oleaut32.lib',
        'gdi32.lib',
        '/link',
        '/SUBSYSTEM:WINDOWS',
      ],
      { env: toolchain.env, cwd: outDir, windowsHide: true }
    )
  } finally {
    await fs.rm(objPath, { force: true })
  }
}

async function compileTrayBridgeWithGcc(toolchain, { trayBridgeSrc, trayBridgeExe }) {
  await execFileAsync(
    toolchain.gccPath,
    [
      '-O2',
      '-Wall',
      '-mwindows',
      '-municode',
      '-static-libgcc',
      '-o',
      trayBridgeExe,
      trayBridgeSrc,
      '-luser32',
      '-lkernel32',
      '-lshell32',
      '-ladvapi32',
      '-lole32',
      '-loleaut32',
    ],
    { env: toolchain.env, windowsHide: true }
  )
}

async function compileTrayBridgeWithMsvc(toolchain, { trayBridgeSrc, trayBridgeExe, outDir }) {
  const objPath = path.join(outDir, 'tray-bridge.obj')
  try {
    await execFileAsync(
      toolchain.clPath,
      [
        '/nologo',
        '/O2',
        '/W3',
        '/utf-8',
        '/MT',
        '/DUNICODE',
        '/D_UNICODE',
        '/D_CRT_SECURE_NO_WARNINGS',
        `/Fo${objPath}`,
        `/Fe${trayBridgeExe}`,
        trayBridgeSrc,
        'user32.lib',
        'kernel32.lib',
        'shell32.lib',
        'advapi32.lib',
        'ole32.lib',
        'oleaut32.lib',
        '/link',
        '/SUBSYSTEM:WINDOWS',
      ],
      { env: toolchain.env, cwd: outDir, windowsHide: true }
    )
  } finally {
    await fs.rm(objPath, { force: true })
  }
}

export async function buildNativeBinaries(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    console.log('[native-hook] Skipping Win32 keyboard hook build on', platform)
    return { compiler: 'skipped', builtKeyHook: false, builtLauncher: false }
  }

  const outDir = options.outDir ?? defaultOutDir
  const srcPath = options.keyHookSrc ?? defaultKeyHookSrc
  const launcherSrc = options.launcherSrc ?? defaultLauncherSrc
  const shellContextSrc = options.shellContextSrc ?? defaultShellContextSrc
  const trayBridgeSrc = options.trayBridgeSrc ?? defaultTrayBridgeSrc
  const appIconPath = options.appIconPath !== undefined ? options.appIconPath : defaultIconPath
  const outExe = path.join(outDir, 'sa-key-hook.exe')
  const launcherExe = path.join(outDir, 'sa-win-launcher.exe')
  const shellContextExe = path.join(outDir, 'sa-shell-context.exe')
  const trayBridgeExe = path.join(outDir, 'sa-tray-bridge.exe')

  const toolchain = options.toolchain ?? resolveNativeCompiler(options)
  if (toolchain.kind === 'none') {
    console.warn(NO_NATIVE_COMPILER_WARNING)
    return { compiler: 'none', builtKeyHook: false, builtLauncher: false }
  }

  if (toolchain.kind === 'msvc') {
    console.log(`[native-hook] gcc not found; falling back to MSVC (${toolchain.clPath})`)
  }

  await fs.mkdir(outDir, { recursive: true })
  let builtKeyHook = false
  let builtLauncher = false
  let builtShellContext = false
  let builtTrayBridge = false

  try {
    if (toolchain.kind === 'gcc') {
      await compileKeyHookWithGcc(toolchain, { srcPath, outExe })
    } else {
      await compileKeyHookWithMsvc(toolchain, { srcPath, outExe, outDir })
    }
    builtKeyHook = true
    console.log(`[native-hook] Built successfully (${toolchain.kind}):`, outExe)
  } catch (err) {
    console.warn(
      `[native-hook] Warning: failed to compile sa-key-hook.exe with ${toolchain.kind}. Alt+Tab hook will be disabled until built:`,
      err instanceof Error ? err.message : String(err)
    )
  }

  try {
    if (toolchain.kind === 'gcc') {
      await compileWinLauncherWithGcc(toolchain, { launcherSrc, launcherExe, outDir, appIconPath })
    } else {
      await compileWinLauncherWithMsvc(toolchain, { launcherSrc, launcherExe, outDir, appIconPath })
    }
    builtLauncher = true
    console.log(`[win-launcher] Built successfully (${toolchain.kind}):`, launcherExe)
  } catch (err) {
    console.warn(
      `[win-launcher] Warning: failed to compile sa-win-launcher.exe with ${toolchain.kind}:`,
      err instanceof Error ? err.message : String(err)
    )
  }

  try {
    if (toolchain.kind === 'gcc') {
      await compileShellContextWithGcc(toolchain, { shellContextSrc, shellContextExe })
    } else {
      await compileShellContextWithMsvc(toolchain, { shellContextSrc, shellContextExe, outDir })
    }
    builtShellContext = true
    console.log(`[shell-context] Built successfully (${toolchain.kind}):`, shellContextExe)
  } catch (err) {
    console.warn(
      `[shell-context] Warning: failed to compile sa-shell-context.exe with ${toolchain.kind}:`,
      err instanceof Error ? err.message : String(err)
    )
  }

  try {
    if (toolchain.kind === 'gcc') {
      await compileTrayBridgeWithGcc(toolchain, { trayBridgeSrc, trayBridgeExe })
    } else {
      await compileTrayBridgeWithMsvc(toolchain, { trayBridgeSrc, trayBridgeExe, outDir })
    }
    builtTrayBridge = true
    console.log(`[tray-bridge] Built successfully (${toolchain.kind}):`, trayBridgeExe)
  } catch (err) {
    console.warn(
      `[tray-bridge] Warning: failed to compile sa-tray-bridge.exe with ${toolchain.kind}:`,
      err instanceof Error ? err.message : String(err)
    )
  }

  return { compiler: toolchain.kind, builtKeyHook, builtLauncher, builtShellContext, builtTrayBridge }
}

async function main() {
  if (process.argv.includes('--check-compiler')) {
    if (process.platform !== 'win32') return
    const tc = resolveNativeCompiler()
    if (tc.kind === 'gcc') {
      console.log(`[编译器] 检测到 MinGW-w64 gcc: ${tc.gccPath}`)
      if (!tc.windresPath) {
        console.warn('[警告] 未找到 windres，构建 superagent.exe 时将跳过图标资源嵌入。')
      }
    } else if (tc.kind === 'msvc') {
      console.log(`[编译器] 未找到 gcc，已回退使用 MSVC: ${tc.clPath}`)
      if (!tc.rcPath) {
        console.warn('[警告] 未找到 Windows SDK rc.exe，构建 superagent.exe 时将跳过图标资源嵌入。')
      }
    } else {
      console.warn(
        '[警告] 未检测到 MinGW-w64 gcc 或 MSVC (cl.exe) 编译器，将跳过 sa-key-hook.exe 与 sa-win-launcher.exe 编译。'
      )
    }
    return
  }

  await buildNativeBinaries()
}

const isDirectCli =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectCli) {
  main().catch((err) => {
    console.warn('[native-hook] Unexpected error:', err)
  })
}
