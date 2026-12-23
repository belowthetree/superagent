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
}

main().catch((err) => {
  console.warn('[native-hook] Unexpected error:', err)
})
