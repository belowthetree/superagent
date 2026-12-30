import crypto from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AcpHttpMcpServerDeclaration, AgentTool } from '@superagent/host-kernel'

export const HOST_MCP_SERVER_NAME = 'superagent-host'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i
const MCP_PATH_RE = /^\/mcp\/([a-f0-9]+)$/

export interface HostMcpToolExecutionResult {
  ok: boolean
  serializedOutput: string
}

export interface HostMcpSessionBindingInput {
  listTools: () => AgentTool[]
  resolveHostToolName?: (mcpName: string) => string | undefined
  executeTool: (
    hostToolName: string,
    args: unknown,
    opts?: { requestSignal?: AbortSignal }
  ) => Promise<HostMcpToolExecutionResult>
}

interface SessionBinding {
  bindingId: string
  sessionId: string
  token: string
  listTools: () => AgentTool[]
  resolveHostToolName?: (mcpName: string) => string | undefined
  executeTool:
    | ((
        hostToolName: string,
        args: unknown,
        opts?: { requestSignal?: AbortSignal }
      ) => Promise<HostMcpToolExecutionResult>)
    | null
  mcpToHostName: Map<string, string>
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

export function toMcpToolName(hostName: string): string {
  const sanitized = hostName.replace(/\./g, '__').replace(/[^a-zA-Z0-9_-]/g, '_')
  if (sanitized.length <= 64) return sanitized
  const hash = crypto.createHash('sha256').update(hostName).digest('hex').slice(0, 6)
  return `${sanitized.slice(0, 57)}_${hash}`
}

function normalizeInputSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  const copy: Record<string, unknown> = { ...schema }
  if (copy.type !== 'object') {
    copy.type = 'object'
  }
  if (!copy.properties || typeof copy.properties !== 'object' || Array.isArray(copy.properties)) {
    copy.properties = {}
  }
  return copy
}

function safeBearerEquals(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false
  const supplied = header.slice('Bearer '.length).trim()
  const a = Buffer.from(supplied, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let finished = false

    req.on('data', (chunk: Buffer) => {
      if (finished) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        finished = true
        const err = new Error('Payload too large') as Error & { statusCode?: number }
        err.statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (finished) return
      finished = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (finished) return
      finished = true
      reject(err)
    })
  })
}

function buildToolListAndMap(tools: AgentTool[]): {
  mcpTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  mcpToHostName: Map<string, string>
} {
  const mcpToHostName = new Map<string, string>()
  const mcpTools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = []

  for (const tool of tools) {
    const base = toMcpToolName(tool.name)
    let candidate = base
    let suffix = 2
    while (mcpToHostName.has(candidate)) {
      const tail = `_${suffix}`
      candidate = `${base.slice(0, Math.max(1, 64 - tail.length))}${tail}`
      suffix += 1
    }
    mcpToHostName.set(candidate, tool.name)
    mcpTools.push({
      name: candidate,
      description: tool.description,
      inputSchema: normalizeInputSchema(tool.inputSchema),
    })
  }

  return { mcpTools, mcpToHostName }
}

/**
 * 宿主内嵌的 Loopback Streamable HTTP MCP 桥接服务。
 * 为外部 ACP 智能体（如 OpenCode、AGY）按会话提供受 Bearer Token 保护的
 * 宿主工具访问入口，复用宿主统一权限校验与审批网关。
 */
export class HostToolMcpBridge {
  private server: http.Server | null = null
  private port: number | null = null
  private startPromise: Promise<number> | null = null
  private readonly bindingsBySession = new Map<string, SessionBinding>()
  private readonly bindingsById = new Map<string, SessionBinding>()

  async ensureStarted(): Promise<number> {
    if (this.server && this.port !== null) {
      return this.port
    }
    if (this.startPromise) {
      return this.startPromise
    }
    this.startPromise = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32603,
                  message: err instanceof Error ? err.message : String(err),
                },
              })
            )
          } else {
            res.end()
          }
        })
      })
      server.once('error', (err) => {
        this.startPromise = null
        reject(err)
      })
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          server.close()
          this.startPromise = null
          reject(new Error('无法获取 Loopback MCP 服务监听端口'))
          return
        }
        server.unref()
        this.server = server
        this.port = addr.port
        resolve(addr.port)
      })
    })
    return this.startPromise
  }

  async bindSession(
    sessionId: string,
    input: HostMcpSessionBindingInput
  ): Promise<AcpHttpMcpServerDeclaration> {
    const port = await this.ensureStarted()
    let binding = this.bindingsBySession.get(sessionId)
    if (binding) {
      // 复用 bindingId 与 token，确保跨多轮对话 ACP 持有的 MCP URL 持续有效
      binding.listTools = input.listTools
      binding.resolveHostToolName = input.resolveHostToolName
      binding.executeTool = input.executeTool
    } else {
      const bindingId = crypto.randomBytes(12).toString('hex')
      const token = crypto.randomBytes(24).toString('hex')
      binding = {
        bindingId,
        sessionId,
        token,
        listTools: input.listTools,
        resolveHostToolName: input.resolveHostToolName,
        executeTool: input.executeTool,
        mcpToHostName: new Map(),
      }
      this.bindingsBySession.set(sessionId, binding)
      this.bindingsById.set(bindingId, binding)
    }

    return {
      type: 'http',
      name: HOST_MCP_SERVER_NAME,
      url: `http://127.0.0.1:${port}/mcp/${binding.bindingId}`,
      headers: [{ name: 'Authorization', value: `Bearer ${binding.token}` }],
    }
  }

  attachActiveRun(
    sessionId: string,
    executeTool: HostMcpSessionBindingInput['executeTool']
  ): boolean {
    const binding = this.bindingsBySession.get(sessionId)
    if (!binding) return false
    binding.executeTool = executeTool
    return true
  }

  clearActiveRun(sessionId: string): void {
    const binding = this.bindingsBySession.get(sessionId)
    if (binding) {
      binding.executeTool = null
    }
  }

  unbindSession(sessionId: string): void {
    const binding = this.bindingsBySession.get(sessionId)
    if (!binding) return
    this.bindingsBySession.delete(sessionId)
    this.bindingsById.delete(binding.bindingId)
  }

  async dispose(): Promise<void> {
    this.bindingsBySession.clear()
    this.bindingsById.clear()
    const server = this.server
    this.server = null
    this.port = null
    this.startPromise = null
    if (!server) return
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections()
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin
    if (typeof origin === 'string' && !LOOPBACK_ORIGIN_RE.test(origin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden origin')
      return
    }

    const rawUrl = req.url ?? '/'
    const qIdx = rawUrl.indexOf('?')
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
    const match = MCP_PATH_RE.exec(pathname)
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return
    }

    const bindingId = match[1]
    const binding = this.bindingsById.get(bindingId)
    if (!binding) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Unknown MCP binding')
      return
    }

    if (!safeBearerEquals(req.headers.authorization, binding.token)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Unauthorized')
      return
    }

    const mcpSessionHeader = req.headers['mcp-session-id']
    if (typeof mcpSessionHeader === 'string' && mcpSessionHeader && mcpSessionHeader !== bindingId) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Session mismatch')
      return
    }

    const method = (req.method ?? '').toUpperCase()
    if (method === 'GET') {
      res.writeHead(405, {
        Allow: 'POST, DELETE',
        'Content-Type': 'text/plain; charset=utf-8',
      })
      res.end('Method not allowed')
      return
    }
    if (method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end('{}')
      return
    }
    if (method !== 'POST') {
      res.writeHead(405, {
        Allow: 'POST, DELETE',
        'Content-Type': 'text/plain; charset=utf-8',
      })
      res.end('Method not allowed')
      return
    }

    let rawBody: string
    try {
      rawBody = await readRequestBody(req)
    } catch (err) {
      const code = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: err instanceof Error ? err.message : String(err) },
        })
      )
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(rawBody)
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

    const isBatch = Array.isArray(parsed)
    const messages: JsonRpcRequest[] = isBatch
      ? (parsed as JsonRpcRequest[])
      : [parsed as JsonRpcRequest]

    // 监听 res.close 而非 req.close：Node 22 读取完请求体后 req.close 会立即触发
    const httpAbortController = new AbortController()
    const onResponseClose = () => {
      if (!res.writableEnded && !httpAbortController.signal.aborted) {
        httpAbortController.abort(new Error('MCP_CLIENT_DISCONNECTED'))
      }
    }
    res.on('close', onResponseClose)

    let hasInitialize = false
    const responses: JsonRpcResponse[] = []
    try {
      for (const msg of messages) {
        if (!msg || typeof msg !== 'object') {
          responses.push({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request' },
          })
          continue
        }
        if (msg.method === 'initialize') {
          hasInitialize = true
        }
        const rpcRes = await this.dispatchJsonRpc(binding, msg, httpAbortController.signal)
        if (rpcRes) {
          responses.push(rpcRes)
        }
      }

      if (res.writableEnded || res.destroyed) return
      if (responses.length === 0) {
        res.writeHead(202)
        res.end()
        return
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
      }
      if (hasInitialize) {
        headers['Mcp-Session-Id'] = binding.bindingId
      }
      res.writeHead(200, headers)
      res.end(JSON.stringify(isBatch ? responses : responses[0]))
    } finally {
      res.off('close', onResponseClose)
    }
  }

  private async dispatchJsonRpc(
    binding: SessionBinding,
    msg: JsonRpcRequest,
    requestSignal?: AbortSignal
  ): Promise<JsonRpcResponse | null> {
    const isNotification = msg.id === undefined
    if (isNotification) {
      return null
    }
    const id = msg.id ?? null
    const method = msg.method
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {}

    if (typeof method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      }
    }

    switch (method) {
      case 'initialize': {
        const requestedVersion =
          typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : DEFAULT_PROTOCOL_VERSION
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: HOST_MCP_SERVER_NAME, version: '1.0.0' },
          },
        }
      }
      case 'ping':
      case 'logging/setLevel':
        return { jsonrpc: '2.0', id, result: {} }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } }
      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } }
      case 'tools/list': {
        const { mcpTools, mcpToHostName } = buildToolListAndMap(binding.listTools())
        binding.mcpToHostName = mcpToHostName
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: mcpTools },
        }
      }
      case 'tools/call': {
        const rawName = typeof params.name === 'string' ? params.name : ''
        if (!rawName) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: missing tool name' },
          }
        }
        const rawArgs = params.arguments ?? {}
        if (binding.mcpToHostName.size === 0) {
          const { mcpToHostName } = buildToolListAndMap(binding.listTools())
          binding.mcpToHostName = mcpToHostName
        }
        const hostToolName =
          binding.mcpToHostName.get(rawName) ??
          binding.resolveHostToolName?.(rawName) ??
          rawName
        if (!binding.executeTool) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: '当前会话没有运行中的任务，无法执行宿主工具',
                  }),
                },
              ],
              isError: true,
            },
          }
        }
        try {
          const execRes = await binding.executeTool(hostToolName, rawArgs, { requestSignal })
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: execRes.serializedOutput }],
              isError: !execRes.ok,
            },
          }
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                  }),
                },
              ],
              isError: true,
            },
          }
        }
      }
      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        }
    }
  }
}
