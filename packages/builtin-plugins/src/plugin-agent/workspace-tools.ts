import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { AgentTool } from '@superagent/host-kernel'
import type { AgentToolRegistry } from './tool-registry'

const MAX_READ_FILE_BYTES = 2 * 1024 * 1024
const MAX_READ_OUTPUT_BYTES = 32 * 1024
const BINARY_PROBE_BYTES = 8192
const MAX_SHELL_STREAM_BYTES = 64 * 1024
const DEFAULT_SHELL_TIMEOUT_MS = 30_000
const MIN_SHELL_TIMEOUT_MS = 1_000
const MAX_SHELL_TIMEOUT_MS = 115_000
const SKIP_RECURSE_DIRS = new Set(['node_modules', '.git'])

function resolveTargetPath(rawPath: string, workspaceRootPath?: string): string {
  const trimmed = rawPath.trim()
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed)
  const base = workspaceRootPath?.trim() || process.cwd()
  return path.resolve(base, trimmed)
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_PROBE_BYTES)
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

function truncateUtf8ByBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, truncated: false }
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true }
}

function appendLimitedUtf8(
  current: { text: string; byteLen: number; truncated: boolean },
  chunk: Buffer,
  maxBytes: number
): void {
  if (current.truncated || chunk.byteLength === 0) {
    if (chunk.byteLength > 0) current.truncated = true
    return
  }
  const remaining = maxBytes - current.byteLen
  if (remaining <= 0) {
    current.truncated = true
    return
  }
  if (chunk.byteLength <= remaining) {
    current.text += chunk.toString('utf8')
    current.byteLen += chunk.byteLength
    return
  }
  let end = remaining
  while (end > 0 && (chunk[end] & 0xc0) === 0x80) end -= 1
  current.text += chunk.subarray(0, end).toString('utf8')
  current.byteLen += end
  current.truncated = true
}

function killShellProcessTree(pid: number | undefined, killSelf: () => boolean): void {
  if (process.platform === 'win32' && pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => undefined)
      killer.unref?.()
    } catch {
      try {
        killSelf()
      } catch {
        // 忽略终止异常
      }
    }
    return
  }
  try {
    killSelf()
  } catch {
    // 忽略终止异常
  }
}

export function registerBuiltinWorkspaceTools(registry: AgentToolRegistry): void {
  const add = <T = Record<string, unknown>>(tool: AgentTool<T, unknown>) => {
    registry.register(tool as AgentTool)
  }

  add<{ path: string; startLine?: number; endLine?: number; limit?: number }>({
    name: 'fs.read_file',
    source: 'builtin',
    visibility: 'all',
    builtinRuntimeOnly: true,
    risk: 'read',
    description:
      '读取本地文本文件内容（支持相对工作区路径或绝对路径、行范围切片，不跳过 .github 等点号目录）',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: '文件路径（相对当前工作区根目录或绝对路径）' },
        startLine: { type: 'number', description: '起始行号（1-based，默认 1）' },
        endLine: { type: 'number', description: '结束行号（1-based，含）' },
        limit: { type: 'number', description: '最多返回行数（默认 300，上限 1000）' },
      },
    },
    execute: async (input, toolCtx) => {
      const rawPath = String(input.path ?? '').trim()
      if (!rawPath) {
        return { ok: false, error: '路径不能为空' }
      }
      const targetPath = resolveTargetPath(rawPath, toolCtx.workspaceRootPath)
      let stat: Awaited<ReturnType<typeof fsp.stat>>
      try {
        stat = await fsp.stat(targetPath)
      } catch (err) {
        return {
          ok: false,
          error: `无法访问文件: ${err instanceof Error ? err.message : String(err)}`,
          path: targetPath,
        }
      }
      if (!stat.isFile()) {
        return { ok: false, error: '目标路径不是普通文件', path: targetPath }
      }
      if (stat.size > MAX_READ_FILE_BYTES) {
        return {
          ok: false,
          error: `文件超过单次读取上限 (${MAX_READ_FILE_BYTES} 字节)`,
          path: targetPath,
          sizeBytes: stat.size,
        }
      }
      const buf = await fsp.readFile(targetPath)
      if (isBinaryBuffer(buf)) {
        return {
          ok: false,
          error: '目标文件为二进制文件，不支持文本读取',
          path: targetPath,
          sizeBytes: stat.size,
        }
      }

      const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n')
      const totalLines = lines.length
      const startLine = clampInt(input.startLine, 1, 1, Math.max(1, totalLines))
      const limit = clampInt(input.limit, 300, 1, 1000)
      const requestedEnd =
        typeof input.endLine === 'number' && Number.isFinite(input.endLine)
          ? Math.max(startLine, Math.floor(input.endLine))
          : startLine + limit - 1
      const endLine = Math.min(totalLines, requestedEnd, startLine + 1000 - 1)

      const sliced = lines.slice(startLine - 1, endLine).join('\n')
      const byteClip = truncateUtf8ByBytes(sliced, MAX_READ_OUTPUT_BYTES)
      return {
        ok: true,
        path: targetPath,
        totalLines,
        startLine,
        endLine,
        truncated: byteClip.truncated || endLine < totalLines,
        content: byteClip.text,
      }
    },
  })

  add<{ path?: string; includeHidden?: boolean; maxDepth?: number; limit?: number }>({
    name: 'fs.list_dir',
    source: 'builtin',
    visibility: 'all',
    builtinRuntimeOnly: true,
    risk: 'read',
    description:
      '列出目录条目（默认包含 .github 等隐藏目录，自动跳过 node_modules 与 .git 深层遍历）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径（省略时默认使用当前工作区根目录）' },
        includeHidden: { type: 'boolean', description: '是否包含点号开头目录/文件，默认 true' },
        maxDepth: { type: 'number', description: '递归深度（1-3，默认 1）' },
        limit: { type: 'number', description: '最多返回条目数（1-500，默认 200）' },
      },
    },
    execute: async (input, toolCtx) => {
      const rawPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : undefined
      const basePath = rawPath ?? toolCtx.workspaceRootPath?.trim()
      if (!basePath) {
        return { ok: false, error: '当前会话未绑定工作区根目录，请显式传入 path 参数' }
      }
      const rootDir = resolveTargetPath(basePath, toolCtx.workspaceRootPath)
      let stat: Awaited<ReturnType<typeof fsp.stat>>
      try {
        stat = await fsp.stat(rootDir)
      } catch (err) {
        return {
          ok: false,
          error: `无法访问目录: ${err instanceof Error ? err.message : String(err)}`,
          path: rootDir,
        }
      }
      if (!stat.isDirectory()) {
        return { ok: false, error: '目标路径不是目录', path: rootDir }
      }

      const includeHidden = input.includeHidden !== false
      const maxDepth = clampInt(input.maxDepth, 1, 1, 3)
      const limit = clampInt(input.limit, 200, 1, 500)
      const entries: Array<{
        name: string
        relativePath: string
        path: string
        isDir: boolean
        sizeBytes?: number
      }> = []
      let truncated = false

      const walk = async (dir: string, depth: number): Promise<void> => {
        if (entries.length >= limit) {
          truncated = true
          return
        }
        let dirents: Dirent[]
        try {
          dirents = await fsp.readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        const sorted = [...dirents].sort((a, b) => {
          const aDir = a.isDirectory()
          const bDir = b.isDirectory()
          if (aDir !== bDir) return aDir ? -1 : 1
          return a.name.localeCompare(b.name)
        })
        for (const d of sorted) {
          if (!includeHidden && d.name.startsWith('.')) continue
          if (entries.length >= limit) {
            truncated = true
            return
          }
          const fullPath = path.join(dir, d.name)
          const relativePath = path.relative(rootDir, fullPath)
          const isDir = d.isDirectory()
          let sizeBytes: number | undefined
          if (!isDir && d.isFile()) {
            try {
              const s = await fsp.stat(fullPath)
              sizeBytes = s.size
            } catch {
              // 忽略瞬时 stat 失败
            }
          }
          entries.push({
            name: d.name,
            relativePath,
            path: fullPath,
            isDir,
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          })
          if (isDir && depth < maxDepth && !SKIP_RECURSE_DIRS.has(d.name)) {
            await walk(fullPath, depth + 1)
          }
        }
      }

      await walk(rootDir, 1)
      return {
        ok: true,
        path: rootDir,
        entries,
        truncated,
      }
    },
  })

  add<{ command: string; cwd?: string; timeoutMs?: number }>({
    name: 'shell.exec',
    source: 'builtin',
    visibility: 'all',
    builtinRuntimeOnly: true,
    risk: 'mutate',
    timeoutMs: 120_000,
    description:
      '在工作区或指定目录下执行本地 Shell 命令（Windows 使用 PowerShell，POSIX 使用 sh；受分级审批策略管控）',
    inputSchema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string', description: '待执行的命令文本' },
        cwd: { type: 'string', description: '可选工作目录（默认当前工作区根目录）' },
        timeoutMs: { type: 'number', description: '超时毫秒（默认 30000，范围 1000-115000）' },
      },
    },
    execute: async (input, toolCtx) => {
      const command = String(input.command ?? '').trim()
      if (!command) {
        return { ok: false, error: '命令不能为空' }
      }
      const rawCwd =
        typeof input.cwd === 'string' && input.cwd.trim()
          ? input.cwd.trim()
          : toolCtx.workspaceRootPath?.trim() || process.cwd()
      const cwd = resolveTargetPath(rawCwd, toolCtx.workspaceRootPath)
      try {
        const st = await fsp.stat(cwd)
        if (!st.isDirectory()) {
          return { ok: false, error: `工作目录不存在或不是目录: ${cwd}`, cwd }
        }
      } catch (err) {
        return {
          ok: false,
          error: `无法访问工作目录: ${err instanceof Error ? err.message : String(err)}`,
          cwd,
        }
      }

      const timeoutMs = clampInt(
        input.timeoutMs,
        DEFAULT_SHELL_TIMEOUT_MS,
        MIN_SHELL_TIMEOUT_MS,
        MAX_SHELL_TIMEOUT_MS
      )

      const isWin = process.platform === 'win32'
      const shellBin = isWin ? 'powershell.exe' : process.env.SHELL || '/bin/sh'
      const shellArgs = isWin
        ? [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`,
          ]
        : ['-c', command]

      if (toolCtx.signal.aborted) {
        return {
          ok: false,
          exitCode: null,
          stdout: '',
          stderr: '命令执行已取消',
          output: '命令执行已取消',
          cwd,
          timedOut: false,
          aborted: true,
          truncated: false,
        }
      }

      return new Promise((resolve) => {
        const stdoutBuf = { text: '', byteLen: 0, truncated: false }
        const stderrBuf = { text: '', byteLen: 0, truncated: false }
        let timedOut = false
        let aborted = false
        let settled = false

        const child = spawn(shellBin, shellArgs, {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })

        let timer: NodeJS.Timeout | undefined

        const finalize = (exitCode: number | null, spawnError?: Error) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          toolCtx.signal.removeEventListener('abort', onAbort)
          if (spawnError && !stderrBuf.text) {
            stderrBuf.text = spawnError.message
          }
          const combined =
            stdoutBuf.text && stderrBuf.text
              ? `${stdoutBuf.text}\n${stderrBuf.text}`
              : stdoutBuf.text || stderrBuf.text
          resolve({
            ok: exitCode === 0 && !timedOut && !aborted && !spawnError,
            exitCode,
            stdout: stdoutBuf.text,
            stderr: stderrBuf.text,
            output: combined,
            cwd,
            timedOut,
            ...(aborted ? { aborted: true } : {}),
            truncated: stdoutBuf.truncated || stderrBuf.truncated,
          })
        }

        const onAbort = () => {
          aborted = true
          killShellProcessTree(child.pid, () => child.kill('SIGTERM'))
        }

        timer = setTimeout(() => {
          timedOut = true
          killShellProcessTree(child.pid, () => child.kill('SIGTERM'))
        }, timeoutMs)
        timer.unref?.()

        toolCtx.signal.addEventListener('abort', onAbort, { once: true })

        child.stdout?.on('data', (chunk: Buffer) => {
          appendLimitedUtf8(stdoutBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), MAX_SHELL_STREAM_BYTES)
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          appendLimitedUtf8(stderrBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), MAX_SHELL_STREAM_BYTES)
        })
        child.once('error', (err) => {
          finalize(null, err)
        })
        child.once('close', (code) => {
          finalize(code)
        })
      })
    },
  })
}
