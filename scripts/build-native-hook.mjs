import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const srcPath = path.join(rootDir, 'packages', 'host-kernel', 'native', 'key-hook.c')
const outDir = path.join(rootDir, 'out', 'native')
const outExe = path.join(outDir, 'sa-key-hook.exe')
const launcherSrc = path.join(rootDir, 'packages', 'host-kernel', 'native', 'win-launcher.c')
const launcherExe = path.join(outDir, 'sa-win-launcher.exe')
const launcherRc = path.join(outDir, 'win-launcher.rc')
const launcherRes = path.join(outDir, 'win-launcher.res.o')
const appIconPath = path.join(rootDir, 'assets', 'chuan-oracle.ico')

async function buildWinLauncher() {
  const extraObjs = []
  try {
    if (existsSync(appIconPath)) {
      const iconForRc = appIconPath.replace(/\\/g, '/')
      await fs.writeFile(launcherRc, `1 ICON "${iconForRc}"\n`, 'utf8')
      try {
        await execFileAsync('windres', ['-O', 'coff', '-i', launcherRc, '-o', launcherRes])
        extraObjs.push(launcherRes)
      } catch (err) {
        console.warn(
          '[win-launcher] Warning: windres failed, building launcher without icon resource:',
          err instanceof Error ? err.message : String(err)
        )
      }
    }

    await execFileAsync('gcc', [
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
    ])
    console.log('[win-launcher] Built successfully:', launcherExe)
  } catch (err) {
    console.warn(
      '[win-launcher] Warning: failed to compile sa-win-launcher.exe with gcc:',
      err instanceof Error ? err.message : String(err)
    )
  } finally {
    await fs.rm(launcherRc, { force: true })
    await fs.rm(launcherRes, { force: true })
  }
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('[native-hook] Skipping Win32 keyboard hook build on', process.platform)
    return
  }

  await fs.mkdir(outDir, { recursive: true })
  try {
    await execFileAsync('gcc', [
      '-O2',
      '-Wall',
      '-static-libgcc',
      '-o',
      outExe,
      srcPath,
      '-luser32',
      '-lkernel32',
      '-lshell32',
    ])
    console.log('[native-hook] Built successfully:', outExe)
  } catch (err) {
    console.warn(
      '[native-hook] Warning: failed to compile sa-key-hook.exe with gcc. Alt+Tab hook will be disabled until built:',
      err instanceof Error ? err.message : String(err)
    )
  }

  await buildWinLauncher()
}

main().catch((err) => {
  console.warn('[native-hook] Unexpected error:', err)
})
