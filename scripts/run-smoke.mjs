import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const require = createRequire(import.meta.url)
const electronPath = require('electron')

const env = {
  ...process.env,
  SUPERAGENT_SMOKE_TEST: '1',
}
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(String(electronPath), [rootDir], {
  cwd: rootDir,
  env,
  stdio: 'inherit',
})

const timeout = setTimeout(() => {
  console.error('[smoke] Timed out after 25s')
  child.kill('SIGKILL')
  process.exit(1)
}, 25000)

child.on('exit', (code) => {
  clearTimeout(timeout)
  process.exit(code ?? 1)
})
