import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { writeAtomic, type AgentTool } from '@superagent/host-kernel'
import {
  DEFAULT_EXTERNAL_MCP_SERVER_CONFIG,
  EXTERNAL_MCP_PRESET_PERMISSIONS,
  truncateToolOutput,
  type ExternalMcpAccessPreset,
  type ExternalMcpPermission,
  type ExternalMcpServerConfig,
  type ExternalMcpServerStatus,
  type ExternalMcpTokenMeta,
} from '@superagent/shared'
import { validateToolInput } from './tool-registry'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_TOKENS = 200
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'

interface StoredTokenRecord extends ExternalMcpTokenMeta {
  tokenHash: string
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

function sha256Hex(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex')
}

function safeHexEquals(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false
  return crypto.timingSafeEqual(Buffer.from(aHex, 'utf8'), Buffer.from(bHex, 'utf8'))
}

function normalizeSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  const copy: Record<string, unknown> = { ...schema }
  if (copy.type !== 'object') copy.type = 'object'
  if (!copy.properties || typeof copy.properties !== 'object' || Array.isArray(copy.properties)) {
    copy.properties = {}
  }
  return copy
}

export function requiredExternalMcpPermission(tool: Pick<AgentTool, 'name' | 'risk'>): ExternalMcpPermission {
  if (tool.name.startsWith('router.')) {
    return tool.risk === 'read' ? 'workspace.read' : 'workspace.write'
  }
  if (tool.name.startsWith('widget.') || tool.name === 'plugin.destroy') {
    return tool.risk === 'read' ? 'desktop.read' : 'widgets.manage'
  }
  if (tool.name === 'config.patch' || tool.name === 'os.set_taskbar_mode') {
    return 'config.manage'
  }
  return tool.risk === 'read' ? 'desktop.read' : 'desktop.write'
}

function toExternalMcpToolName(name: string): string {
  const sanitized = name.replace(/\./g, '__').replace(/[^a-zA-Z0-9_-]/g, '_')
  if (sanitized.length <= 64) return sanitized
  const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 6)
  return `${sanitized.slice(0, 57)}_${hash}`
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        done = true
        const err = new Error('Payload too large') as Error & { statusCode?: number }
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export interface ExternalMcpServerDeps {
  agentDir: string
  listTools: () => AgentTool[]
  executeTool: (tool: AgentTool, args: Record<string, unknown>) => Promise<unknown>
  getOutputMaxBytes?: () => number
}

/**
 * 面向外部客户端（如 Claude Code、Codex、脚本）的可选 Streamable HTTP MCP 服务器。
 * - 默认关闭；开启后监听 `POST /mcp`。
 * - 携带浏览器 `Origin` 请求头一律返回 403，非 POST 返回 405，其余路径返回 404。
 * - Token 仅持久化 SHA-256 哈希，按 preset 展开的语义权限严格过滤暴露工具。
 */
export class ExternalMcpServer {
  readonly tokensPath: string
  private readonly deps: ExternalMcpServerDeps
  private server: http.Server | null = null
  private boundPort: number | null = null
  private config: ExternalMcpServerConfig = { ...DEFAULT_EXTERNAL_MCP_SERVER_CONFIG }
  private lastError: string | undefined
  private tokenCache: StoredTokenRecord[] | null = null
  private writeTail: Promise<unknown> = Promise.resolve()

  constructor(deps: ExternalMcpServerDeps) {
    this.deps = deps
    this.tokensPath = path.join(deps.agentDir, 'mcp-tokens.json')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeTail.then(fn, fn)
    this.writeTail = task.then(() => undefined, () => undefined)
    return task
  }

  private async loadTokens(): Promise<StoredTokenRecord[]> {
    if (this.tokenCache) return this.tokenCache
    try {
      const raw = await fsp.readFile(this.tokensPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        this.tokenCache = parsed.filter(
          (r): r is StoredTokenRecord =>
            r &&
            typeof r === 'object' &&
            typeof r.id === 'string' &&
            typeof r.tokenHash === 'string' &&
            Array.isArray(r.permissions)
        )
        return this.tokenCache
      }
    } catch {
      // 文件不存在或损坏时回退为空列表
    }
    this.tokenCache = []
    return this.tokenCache
  }

  private async saveTokens(tokens: StoredTokenRecord[]): Promise<void> {
    this.tokenCache = tokens
    await writeAtomic(this.tokensPath, JSON.stringify(tokens, null, 2))
  }

  getStatus(): ExternalMcpServerStatus {
    const running = Boolean(this.server && this.boundPort !== null)
    const port = this.boundPort ?? this.config.port
    const host = this.config.host || '127.0.0.1'
    const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host
    return {
      enabled: this.config.enabled,
      running,
      host,
      port,
      ...(running ? { url: `http://${displayHost}:${port}/mcp` } : {}),
      requireAuth: this.config.requireAuth,
      defaultPreset: this.config.defaultPreset,
      tokenCount: this.tokenCache?.length ?? 0,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    }
  }

  async listTokens(): Promise<ExternalMcpTokenMeta[]> {
    const tokens = await this.loadTokens()
    return tokens.map(({ tokenHash: _hash, ...meta }) => ({
      ...meta,
      permissions: [...meta.permissions],
    }))
  }

  async createToken(input: {
    name: string
    preset: ExternalMcpAccessPreset
  }): Promise<{ token: string; record: ExternalMcpTokenMeta }> {
    return this.enqueue(async () => {
      const cleanName = input.name.trim()
      if (!cleanName) throw new Error('Token 名称不能为空')
      if (cleanName.includes('\0')) throw new Error('Token 名称不能包含 NUL 字符')
      const tokens = await this.loadTokens()
      if (tokens.length >= MAX_TOKENS) {
        throw new Error(`最多允许保存 ${MAX_TOKENS} 个 MCP Token`)
      }
      const id = crypto.randomBytes(8).toString('hex')
      const secret = crypto.randomBytes(32).toString('base64url')
      const token = `smcp_${id}_${secret}`
      const permissions = [...(EXTERNAL_MCP_PRESET_PERMISSIONS[input.preset] ?? EXTERNAL_MCP_PRESET_PERMISSIONS.read)]
      const stored: StoredTokenRecord = {
        id,
        name: cleanName,
        prefix: `smcp_${id}_`,
        preset: input.preset,
        permissions,
        tokenHash: sha256Hex(token),
        createdAt: Date.now(),
      }
      await this.saveTokens([...tokens, stored])
      const { tokenHash: _hash, ...record } = stored
      return { token, record }
    })
  }

  async revokeToken(tokenId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const tokens = await this.loadTokens()
      const next = tokens.filter((t) => t.id !== tokenId)
      if (next.length === tokens.length) return false
      await this.saveTokens(next)
      return true
    })
  }

  async applyConfig(nextCfg?: ExternalMcpServerConfig): Promise<ExternalMcpServerStatus> {
    const normalized: ExternalMcpServerConfig = {
      ...DEFAULT_EXTERNAL_MCP_SERVER_CONFIG,
      ...(nextCfg ?? {}),
      host: (nextCfg?.host?.trim() || '127.0.0.1'),
      port:
        typeof nextCfg?.port === 'number' && Number.isFinite(nextCfg.port) && nextCfg.port >= 0 && nextCfg.port <= 65535
          ? Math.floor(nextCfg.port)
          : DEFAULT_EXTERNAL_MCP_SERVER_CONFIG.port,
    }
    await this.loadTokens()

    const sameListener =
      this.server !== null &&
      this.config.enabled === normalized.enabled &&
      this.config.host === normalized.host &&
      this.config.port === normalized.port

    this.config = normalized
    this.lastError = undefined

    if (!normalized.enabled) {
      await this.close()
      return this.getStatus()
    }
    if (sameListener) {
      return this.getStatus()
    }

    await this.close()
    await new Promise<void>((resolve) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
              })
            )
          }
        })
      })
      server.once('error', (err) => {
        this.lastError = err.message
        this.server = null
        this.boundPort = null
        resolve()
      })
      server.listen(normalized.port, normalized.host, () => {
        const addr = server.address()
        this.server = server
        this.boundPort = addr && typeof addr === 'object' ? addr.port : normalized.port
        this.lastError = undefined
        resolve()
      })
    })
    return this.getStatus()
  }

  async close(): Promise<void> {
    const srv = this.server
    this.server = null
    this.boundPort = null
    if (!srv) return
    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
      if (typeof (srv as { closeAllConnections?: () => void }).closeAllConnections === 'function') {
        ;(srv as { closeAllConnections: () => void }).closeAllConnections()
      }
    })
  }

  private async authenticate(authHeader: string | undefined): Promise<Set<ExternalMcpPermission> | null> {
    if (!this.config.requireAuth) {
      return new Set(EXTERNAL_MCP_PRESET_PERMISSIONS[this.config.defaultPreset] ?? EXTERNAL_MCP_PRESET_PERMISSIONS.read)
    }
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null
    const rawToken = authHeader.slice('Bearer '.length).trim()
    if (!rawToken) return null
    const digest = sha256Hex(rawToken)
    const tokens = await this.loadTokens()
    const matched = tokens.find((t) => safeHexEquals(t.tokenHash, digest))
    if (!matched) return null
    const now = Date.now()
    if (!matched.lastUsedAt || now - matched.lastUsedAt > 60_000) {
      matched.lastUsedAt = now
      void this.enqueue(async () => {
        const cur = await this.loadTokens()
        const target = cur.find((t) => t.id === matched.id)
        if (target) {
          target.lastUsedAt = now
          await this.saveTokens(cur)
        }
      }).catch(() => undefined)
    }
    return new Set(matched.permissions)
  }

  private listAuthorizedTools(perms: Set<ExternalMcpPermission>): Array<{
    mcpName: string
    tool: AgentTool
  }> {
    const all = this.deps
      .listTools()
      .filter((t) => t.visibility !== 'worker' && t.source !== 'mcp')
    const out: Array<{ mcpName: string; tool: AgentTool }> = []
    const usedNames = new Set<string>()
    for (const tool of all) {
      if (!perms.has(requiredExternalMcpPermission(tool))) continue
      const base = toExternalMcpToolName(tool.name)
      let candidate = base
      let idx = 2
      while (usedNames.has(candidate)) {
        const tail = `_${idx}`
        candidate = `${base.slice(0, Math.max(1, 64 - tail.length))}${tail}`
        idx += 1
      }
      usedNames.add(candidate)
      out.push({ mcpName: candidate, tool })
    }
    return out
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Not Found' }))
      return
    }
    if (req.headers.origin) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Browser Origin rejected' }))
      return
    }
    if ((req.method || '').toUpperCase() !== 'POST') {
      res.writeHead(405, {
        Allow: 'POST',
        'Content-Type': 'application/json; charset=utf-8',
      })
      res.end(JSON.stringify({ error: 'Method Not Allowed' }))
      return
    }

    const perms = await this.authenticate(req.headers.authorization)
    if (!perms) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }

    let rawBody: string
    try {
      rawBody = await readBody(req)
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 400
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Bad Request' }))
      return
    }

    let parsed: JsonRpcRequest | JsonRpcRequest[]
    try {
      parsed = JSON.parse(rawBody) as JsonRpcRequest | JsonRpcRequest[]
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })
      )
      return
    }

    if (Array.isArray(parsed)) {
      const responses: JsonRpcResponse[] = []
      for (const item of parsed) {
        const resp = await this.dispatchRpc(item, perms)
        if (resp) responses.push(resp)
      }
      if (responses.length === 0) {
        res.writeHead(202)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(responses))
      return
    }

    const resp = await this.dispatchRpc(parsed, perms)
    if (!resp) {
      res.writeHead(202)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(resp))
  }

  private async dispatchRpc(
    req: JsonRpcRequest,
    perms: Set<ExternalMcpPermission>
  ): Promise<JsonRpcResponse | null> {
    if (!req || typeof req !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const isNotification = req.id === undefined
    const id = req.id ?? null

    switch (req.method) {
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null
      case 'initialize':
        if (isNotification) return null
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: DEFAULT_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'superagent-external-mcp', version: '1.0.0' },
          },
        }
      case 'ping':
        if (isNotification) return null
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list': {
        if (isNotification) return null
        const authorized = this.listAuthorizedTools(perms)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: authorized.map(({ mcpName, tool }) => ({
              name: mcpName,
              description: tool.description,
              inputSchema: normalizeSchema(tool.inputSchema),
            })),
          },
        }
      }
      case 'tools/call': {
        if (isNotification) return null
        const name = typeof req.params?.name === 'string' ? req.params.name : ''
        const args = req.params?.arguments ?? {}
        const authorized = this.listAuthorizedTools(perms)
        const matched = authorized.find((e) => e.mcpName === name || e.tool.name === name)
        if (!matched) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: `工具不可用或权限不足: ${name}` }) }],
            },
          }
        }
        const check = validateToolInput(matched.tool.inputSchema, args)
        if (!check.ok) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: check.error }) }],
            },
          }
        }
        try {
          const raw = await this.deps.executeTool(matched.tool, check.value)
          const truncated = truncateToolOutput(raw, this.deps.getOutputMaxBytes?.() ?? 16384)
          const text =
            typeof truncated.value === 'string'
              ? truncated.value
              : JSON.stringify(truncated.value, null, 2)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: false,
              content: [{ type: 'text', text }],
            },
          }
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                  }),
                },
              ],
            },
          }
        }
      }
      default:
        if (isNotification) return null
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${String(req.method)}` },
        }
    }
  }
}
