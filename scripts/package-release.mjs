import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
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

function run(command, args, options = {}) {
  execFileSync(command, args, {
    cwd: rootDir,
    stdio: 'inherit',
    ...options,
  })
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

  // 仅包含生产依赖的运行时 manifest。
  // 锁定为 pnpm install 实际解析的精确版本，确保构建可复现。
  const dependencies = {}
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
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

  console.log(`[package-release] Installing production dependencies for ${platform}/${arch}...`)
  run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock'], {
    cwd: appDir,
    shell: isWindows,
  })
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
    if (!existsSync(launcherBin)) {
      throw new Error(
        'Windows launcher not found at out/native/sa-win-launcher.exe. Run `pnpm build` first.'
      )
    }
    await fs.cp(electronDist, stageDir, { recursive: true })
    if (!existsSync(path.join(stageDir, 'electron.exe'))) {
      throw new Error('Electron runtime not found in node_modules/electron/dist. Run `pnpm install` first.')
    }
    await fs.rename(path.join(stageDir, 'electron.exe'), path.join(stageDir, 'superagent-runtime.exe'))
    await fs.copyFile(launcherBin, path.join(stageDir, 'superagent.exe'))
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

async function archive(distDir, bundleName, zipPath) {
  if (isMac) {
    run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundleName, path.basename(zipPath)], {
      cwd: distDir,
    })
    return
  }
  if (isLinux) {
    run('tar', ['-czf', zipPath, '-C', distDir, bundleName])
    return
  }
  // Windows：内置 bsdtar 可直接创建 zip 压缩包。
  run('tar', ['-a', '-c', '-f', zipPath, '-C', distDir, bundleName])
}

async function main() {
  if (!isWindows && !isMac && !isLinux) {
    throw new Error(`Unsupported platform: ${platform}`)
  }

  const pkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'))
  const version = String(pkg.version ?? '').trim()
  if (!version) throw new Error('package.json is missing a version.')

  const builtMain = path.join(rootDir, 'out', 'main', 'bootstrap.js')
  if (!existsSync(builtMain)) {
    throw new Error('Build output not found in out/. Run `pnpm build` first.')
  }

  const platformLabel = PLATFORM_LABELS[platform]
  const bundleName = `superagent-${version}-${platformLabel}-${arch}`
  const distDir = path.join(rootDir, 'dist')
  const stageDir = path.join(distDir, bundleName)
  const extension = isLinux ? 'tar.gz' : 'zip'
  const archivePath = path.join(distDir, `${bundleName}.${extension}`)

  console.log(`[package-release] Staging ${bundleName}...`)
  await fs.rm(stageDir, { recursive: true, force: true })
  await fs.rm(archivePath, { force: true })
  await fs.mkdir(distDir, { recursive: true })

  const appDir = await stageRuntime(stageDir)
  await stageApp(appDir, pkg, version)

  console.log('[package-release] Creating archive...')
  await archive(distDir, bundleName, archivePath)

  await fs.rm(stageDir, { recursive: true, force: true })
  const sizeMb = (await fs.stat(archivePath)).size / (1024 * 1024)
  console.log(`[package-release] Done: ${path.relative(rootDir, archivePath)} (${sizeMb.toFixed(1)} MB)`)
}

main().catch((err) => {
  console.error('[package-release] Failed:', err instanceof Error ? err.message : err)
  process.exit(1)
})
