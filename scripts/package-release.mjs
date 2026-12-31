import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const platform = process.platform
const arch = process.arch
const isWindows = platform === 'win32'
const isMac = platform === 'darwin'
const isLinux = platform === 'linux'

const PLATFORM_LABELS = {
  win32: 'win',
  darwin: 'mac',
  linux: 'linux',
}

/**
 * 纯 JS 依赖均已在 `electron-vite build` 中内联进 `out/main`、`out/preload` 与 `out/renderer`，
 * 运行时仅保留真正的原生二进制扩展/子进程包作为外部依赖。
 */
const EXTERNAL_RUNTIME_DEPS = new Set(['esbuild'])
const ASAR_INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024

function run(command, args, options = {}) {
  execFileSync(command, args, {
    cwd: rootDir,
    stdio: 'inherit',
    ...options,
  })
}

function computeAsarIntegrity(buf) {
  const hash = createHash('sha256').update(buf).digest('hex')
  const blocks = []
  for (let offset = 0; offset < buf.length; offset += ASAR_INTEGRITY_BLOCK_SIZE) {
    const slice = buf.subarray(offset, Math.min(buf.length, offset + ASAR_INTEGRITY_BLOCK_SIZE))
    blocks.push(createHash('sha256').update(slice).digest('hex'))
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
    blocks,
  }
}

export function shouldUnpackRelPath(relPosix) {
  return (
    relPosix === 'out/native' ||
    relPosix.startsWith('out/native/') ||
    relPosix === 'out/worker' ||
    relPosix.startsWith('out/worker/') ||
    relPosix.endsWith('/tier2-worker.js') ||
    relPosix === 'assets' ||
    relPosix.startsWith('assets/') ||
    relPosix === 'node_modules' ||
    relPosix.startsWith('node_modules/')
  )
}

/**
 * 零外部依赖构建标准 Electron ASAR v4 归档与 `app.asar.unpacked` 目录。
 * 遵循 Chromium Pickle 4 字节对齐头格式与 SHA-256 块完整性索引。
 */
export async function packAppAsar(srcDir, asarPath, unpackedDir) {
  const headerRoot = { files: {} }
  const packedFiles = []
  let currentOffset = 0n

  async function walk(absDir, relPosix, nodeFiles) {
    const entries = await fs.readdir(absDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      const childAbs = path.join(absDir, entry.name)
      const childRel = relPosix ? `${relPosix}/${entry.name}` : entry.name
      const unpacked = shouldUnpackRelPath(childRel)
      const st = await fs.lstat(childAbs)

      if (st.isSymbolicLink()) {
        const linkTarget = await fs.readlink(childAbs)
        if (unpacked) {
          const dest = path.join(unpackedDir, ...childRel.split('/'))
          await fs.mkdir(path.dirname(dest), { recursive: true })
          await fs.symlink(linkTarget, dest)
        }
        nodeFiles[entry.name] = unpacked ? { link: linkTarget, unpacked: true } : { link: linkTarget }
        continue
      }

      if (st.isDirectory()) {
        const dirEntry = unpacked ? { unpacked: true, files: {} } : { files: {} }
        nodeFiles[entry.name] = dirEntry
        await walk(childAbs, childRel, dirEntry.files)
        continue
      }

      if (!st.isFile()) continue

      const buf = await fs.readFile(childAbs)
      const integrity = computeAsarIntegrity(buf)
      const executable = !isWindows && (st.mode & 0o111) !== 0

      if (unpacked) {
        const dest = path.join(unpackedDir, ...childRel.split('/'))
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.copyFile(childAbs, dest)
        if (executable) await fs.chmod(dest, st.mode)
        nodeFiles[entry.name] = {
          size: buf.length,
          unpacked: true,
          ...(executable ? { executable: true } : {}),
          integrity,
        }
      } else {
        nodeFiles[entry.name] = {
          size: buf.length,
          offset: currentOffset.toString(),
          ...(executable ? { executable: true } : {}),
          integrity,
        }
        currentOffset += BigInt(buf.length)
        packedFiles.push(childAbs)
      }
    }
  }

  await walk(srcDir, '', headerRoot.files)

  const jsonBuf = Buffer.from(JSON.stringify(headerRoot), 'utf8')
  const jsonLen = jsonBuf.length
  const alignedJsonLen = (jsonLen + 3) & ~3
  const headerPrefix = Buffer.alloc(16 + alignedJsonLen, 0)
  headerPrefix.writeUInt32LE(4, 0)
  headerPrefix.writeUInt32LE(8 + alignedJsonLen, 4)
  headerPrefix.writeUInt32LE(4 + alignedJsonLen, 8)
  headerPrefix.writeUInt32LE(jsonLen, 12)
  jsonBuf.copy(headerPrefix, 16)

  const out = createWriteStream(asarPath)
  const writeChunk = async (chunk) => {
    if (!out.write(chunk)) {
      await once(out, 'drain')
    }
  }

  await writeChunk(headerPrefix)
  for (const filePath of packedFiles) {
    const buf = await fs.readFile(filePath)
    if (buf.length > 0) {
      await writeChunk(buf)
    }
  }

  out.end()
  await once(out, 'finish')
}

async function stageApp(appDir, pkg, version) {
  await fs.mkdir(appDir, { recursive: true })

  // 构建产物与文档。
  await fs.cp(path.join(rootDir, 'out'), path.join(appDir, 'out'), { recursive: true })
  await fs.rm(path.join(appDir, 'out', 'native', 'sa-win-launcher.exe'), { force: true })
  const assetsSrc = path.join(rootDir, 'assets')
  if (existsSync(assetsSrc)) {
    await fs.cp(assetsSrc, path.join(appDir, 'assets'), { recursive: true })
  }
  for (const file of ['README.md', 'README.zh-CN.md', 'LICENSE']) {
    const src = path.join(rootDir, file)
    if (existsSync(src)) await fs.copyFile(src, path.join(appDir, file))
  }

  // 仅保留未被打包进 out/main 的二进制运行时依赖（esbuild）；原生 Win32 能力由 out/native/sa-native-core.exe 与 sa-inproc-shim.node 承担。
  // 锁定为 pnpm install 实际解析的精确版本，确保构建可复现且体积最小。
  const dependencies = {}
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
    if (!EXTERNAL_RUNTIME_DEPS.has(name)) continue
    const depManifest = path.join(rootDir, 'node_modules', ...name.split('/'), 'package.json')
    try {
      const depPkg = JSON.parse(await fs.readFile(depManifest, 'utf8'))
      dependencies[name] = depPkg.version ?? range
    } catch {
      dependencies[name] = range
    }
  }
  const runtimePkg = {
    name: pkg.name,
    version,
    private: true,
    description: pkg.description,
    main: pkg.main,
    license: pkg.license,
    dependencies,
  }
  await fs.writeFile(path.join(appDir, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`)

  if (Object.keys(dependencies).length > 0) {
    console.log(
      `[package-release] Installing external native dependencies (${Object.keys(dependencies).join(', ')}) for ${platform}/${arch}...`
    )
    run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock'], {
      cwd: appDir,
      shell: isWindows,
    })
  }

  const resourcesDir = path.dirname(appDir)
  const asarPath = path.join(resourcesDir, 'app.asar')
  const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked')
  console.log('[package-release] Packing app.asar + app.asar.unpacked...')
  await packAppAsar(appDir, asarPath, unpackedDir)
  await fs.rm(appDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

async function stageRuntime(stageDir) {
  const electronDist = path.join(rootDir, 'node_modules', 'electron', 'dist')
  const electronInstaller = path.join(rootDir, 'node_modules', 'electron', 'install.js')
  if (!existsSync(electronDist)) {
    if (!existsSync(electronInstaller)) {
      throw new Error('Electron runtime not found in node_modules/electron/dist. Run `pnpm install` first.')
    }
    console.log('[package-release] Downloading Electron runtime binary...')
    run(process.execPath, [electronInstaller])
  }
  if (!existsSync(electronDist)) {
    throw new Error('Electron runtime not found in node_modules/electron/dist after install.js.')
  }
  await fs.mkdir(stageDir, { recursive: true })
  if (isWindows) {
    const launcherBin = path.join(rootDir, 'out', 'native', 'sa-win-launcher.exe')
    await fs.cp(electronDist, stageDir, {
      recursive: true,
      filter: (src) => path.basename(src).toLowerCase() !== 'default_app.asar',
    })
    if (!existsSync(path.join(stageDir, 'electron.exe'))) {
      throw new Error('Electron runtime not found in node_modules/electron/dist. Run `pnpm install` first.')
    }
    if (existsSync(launcherBin)) {
      await fs.rename(path.join(stageDir, 'electron.exe'), path.join(stageDir, 'superagent-runtime.exe'))
      await fs.copyFile(launcherBin, path.join(stageDir, 'superagent.exe'))
    } else {
      console.warn(
        '[package-release] Warning: out/native/sa-win-launcher.exe not found (neither gcc nor MSVC available); falling back to Electron executable as superagent.exe.'
      )
      await fs.rename(path.join(stageDir, 'electron.exe'), path.join(stageDir, 'superagent.exe'))
    }
    await fs.rm(path.join(stageDir, 'resources', 'default_app.asar'), { force: true })
    return path.join(stageDir, 'resources', 'app')
  }

  // 保留可执行权限与 bundle 符号链接（对 macOS framework 至关重要）。
  run('cp', ['-a', `${electronDist}${path.sep}.`, stageDir])

  if (isLinux) {
    if (!existsSync(path.join(stageDir, 'electron'))) {
      throw new Error('Electron runtime not found in node_modules/electron/dist. Run `pnpm install` first.')
    }
    await fs.rename(path.join(stageDir, 'electron'), path.join(stageDir, 'superagent'))
    await fs.chmod(path.join(stageDir, 'superagent'), 0o755)
    await fs.rm(path.join(stageDir, 'resources', 'default_app.asar'), { force: true })
    return path.join(stageDir, 'resources', 'app')
  }

  if (isMac) {
    const sourceApp = path.join(stageDir, 'Electron.app')
    if (!existsSync(sourceApp)) {
      throw new Error('Electron.app not found in node_modules/electron/dist. Run `pnpm install` first.')
    }
    const targetApp = path.join(stageDir, 'superagent.app')
    await fs.rename(sourceApp, targetApp)
    await fs.rm(path.join(targetApp, 'Contents', 'Resources', 'default_app.asar'), { force: true })
    return path.join(targetApp, 'Contents', 'Resources', 'app')
  }

  throw new Error(`Unsupported platform: ${platform}`)
}

async function archive(stageParent, bundleName, zipPath) {
  if (isMac) {
    run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundleName, zipPath], {
      cwd: stageParent,
    })
    return
  }
  if (isLinux) {
    run('tar', ['-czf', zipPath, '-C', stageParent, bundleName])
    return
  }
  // Windows：内置 bsdtar 可直接创建 zip 压缩包。
  run('tar', ['-a', '-c', '-f', zipPath, '-C', stageParent, bundleName])
}

export function parseReleaseArgs(argv = process.argv.slice(2)) {
  let includeVersion = true
  let bundleName = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--no-version') {
      includeVersion = false
      continue
    }
    if (arg === '--bundle-name') {
      const value = argv[i + 1]
      if (!value || value.trim() === '' || value.startsWith('-')) {
        throw new Error('Missing or invalid value for --bundle-name.')
      }
      bundleName = value.trim()
      i += 1
      continue
    }
    if (arg.startsWith('--bundle-name=')) {
      const value = arg.slice('--bundle-name='.length)
      if (!value || value.trim() === '' || value.startsWith('-')) {
        throw new Error('Missing or invalid value for --bundle-name.')
      }
      bundleName = value.trim()
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  return { includeVersion, bundleName }
}

export function resolveBundleName({
  version,
  platform: targetPlatform = platform,
  arch: targetArch = arch,
  includeVersion = true,
  bundleName = null,
} = {}) {
  if (bundleName !== null && bundleName !== undefined) {
    const trimmedName = String(bundleName).trim()
    if (!trimmedName || trimmedName === '.' || trimmedName === '..' || /[\\/:*?"<>|]/.test(trimmedName)) {
      throw new Error(`Invalid bundle name: "${bundleName}"`)
    }
    return trimmedName
  }

  const platformLabel = PLATFORM_LABELS[targetPlatform]
  if (!platformLabel) {
    throw new Error(`Unsupported platform: ${targetPlatform}`)
  }

  if (!includeVersion) {
    return `superagent-${platformLabel}-${targetArch}`
  }

  const trimmedVersion = String(version ?? '').trim()
  if (!trimmedVersion) {
    throw new Error('package.json is missing a version.')
  }
  return `superagent-${trimmedVersion}-${platformLabel}-${targetArch}`
}

async function main(argv = process.argv.slice(2)) {
  if (!isWindows && !isMac && !isLinux) {
    throw new Error(`Unsupported platform: ${platform}`)
  }

  const options = parseReleaseArgs(argv)
  const pkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'))
  const version = String(pkg.version ?? '').trim()
  if (!version) throw new Error('package.json is missing a version.')

  const builtMain = path.join(rootDir, 'out', 'main', 'bootstrap.js')
  const builtWorker = path.join(rootDir, 'out', 'worker', 'tier2-worker.js')
  if (!existsSync(builtMain) || !existsSync(builtWorker)) {
    throw new Error('Build output not found in out/. Run `pnpm build` first.')
  }

  const bundleName = resolveBundleName({
    version,
    platform,
    arch,
    includeVersion: options.includeVersion,
    bundleName: options.bundleName,
  })
  const distDir = path.join(rootDir, 'dist')
  const extension = isLinux ? 'tar.gz' : 'zip'
  const archivePath = path.join(distDir, `${bundleName}.${extension}`)

  console.log(`[package-release] Staging ${bundleName}...`)
  await fs.rm(archivePath, { force: true })
  await fs.mkdir(distDir, { recursive: true })

  // 在系统临时目录中暂存，避免 IDE / Electron 文件监听器占用工作区内 .asar 句柄导致 Windows EBUSY。
  const stageParent = await fs.mkdtemp(path.join(os.tmpdir(), 'superagent-release-'))
  const stageDir = path.join(stageParent, bundleName)
  try {
    const appDir = await stageRuntime(stageDir)
    await stageApp(appDir, pkg, version)

    console.log('[package-release] Creating archive...')
    await archive(stageParent, bundleName, archivePath)
  } finally {
    await fs.rm(stageParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  const sizeMb = (await fs.stat(archivePath)).size / (1024 * 1024)
  console.log(`[package-release] Done: ${path.relative(rootDir, archivePath)} (${sizeMb.toFixed(1)} MB)`)
}

const isDirectCli =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectCli) {
  main().catch((err) => {
    console.error('[package-release] Failed:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
