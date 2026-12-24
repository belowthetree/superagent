import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  expandEnvPlaceholders,
  type AgentMcpServerConfig,
  type McpServerHealth,
  type ToolRiskLevel,
} from '@superagent/shared'
import type { AgentTool } from '@superagent/host-kernel'
import type { AgentToolRegistry } from './tool-registry'

export interface McpClientLike {
  connect(transport: unknown): Promise<void>
  listTools(): Promise<{
    tools: Array<{
      name: string
      description?: string
      inputSchema?: Record<string, unknown>
    }>
  }>
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>
  close(): Promise<void>
}

export interface McpTransportLike {
  pid?: number | null
  close(): Promise<void>
}

export type McpClientFactory = (
  serverId: string,
  config: AgentMcpServerConfig
) => { client: McpClientLike; transport: McpTransportLike }

interface ManagedMcpConnection {
  serverId: string
  config: AgentMcpServerConfig
  client: McpClientLike
  transport: McpTransportLike
  health: McpServerHealth
}

function defaultMcpClientFactory(
  _serverId: string,
  config: AgentMcpServerConfig
): { client: McpClientLike; transport: McpTransportLike } {
  const client = new Client({
    name: 'superagent-desktop',
    version: '0.1.0',
  }) as unknown as McpClientLike

  if (config.transport === 'stdio') {
    if (!config.command) {
      throw new Error('stdio MCP server requires `command`')
    }
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v
    }
    for (const [k, v] of Object.entries(config.env ?? {})) {
      env[k] = expandEnvPlaceholders(v, process.env)
    }
    const transport = new StdioClientTransport({
      command: config.command,
      args: (config.args ?? []).map((arg) => expandEnvPlaceholders(arg, process.env)),
      env,
      cwd: config.cwd,
      stderr: 'pipe',
    }) as unknown as McpTransportLike
    return { client, transport }
  }

  if (!config.url) {
    throw new Error('streamable-http MCP server requires `url`')
  }
  const expandedUrl = expandEnvPlaceholders(config.url, process.env)
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(config.headers ?? {})) {
    headers[k] = expandEnvPlaceholders(v, process.env)
  }
  const transport = new StreamableHTTPClientTransport(new URL(expandedUrl), {
    requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
  }) as unknown as McpTransportLike
  return { client, transport }
}

/**
 * Manages MCP server lifecycles via the official `@modelcontextprotocol/sdk`
 * (`Client`, `StdioClientTransport`, `StreamableHTTPClientTransport`), bridging discovered
 * tools into `AgentToolRegistry` under `mcp.<serverId>.<toolName>`.
 */
export class McpClientManager {
  private readonly registry: AgentToolRegistry
  private readonly connections = new Map<string, ManagedMcpConnection>()
  private readonly healthMap = new Map<string, McpServerHealth>()
  private factory: McpClientFactory = defaultMcpClientFactory

  constructor(registry: AgentToolRegistry) {
    this.registry = registry
  }

  setClientFactoryForTesting(factory: McpClientFactory | null): void {
    this.factory = factory ?? defaultMcpClientFactory
  }

  getHealthList(): McpServerHealth[] {
    return Array.from(this.healthMap.values()).map((h) => ({ ...h }))
  }

  async syncServers(servers: Record<string, AgentMcpServerConfig>): Promise<McpServerHealth[]> {
    await this.disposeAll()

    for (const [serverId, cfg] of Object.entries(servers ?? {})) {
      if (!cfg.enabled) {
        this.healthMap.set(serverId, {
          serverId,
          transport: cfg.transport,
          enabled: false,
          status: 'disabled',
          toolCount: 0,
          updatedAt: Date.now(),
        })
        continue
      }
      await this.connectServer(serverId, cfg)
    }

    return this.getHealthList()
  }

  private async connectServer(serverId: string, cfg: AgentMcpServerConfig): Promise<void> {
    const startedAt = Date.now()
    this.healthMap.set(serverId, {
      serverId,
      transport: cfg.transport,
      enabled: true,
      status: 'connecting',
      toolCount: 0,
      updatedAt: startedAt,
    })

    let transport: McpTransportLike | null = null
    try {
      const pair = this.factory(serverId, cfg)
      transport = pair.transport
      const client = pair.client
      await client.connect(transport)
      const toolsResp = await client.listTools()
      const latencyMs = Date.now() - startedAt
      const tools = toolsResp?.tools ?? []

      const prefix = `mcp.${serverId}.`
      this.registry.unregisterByPrefix(prefix)

      for (const t of tools) {
        const risk: ToolRiskLevel = cfg.toolRisks?.[t.name] ?? cfg.defaultRisk ?? 'mutate'
        const fullName = `${prefix}${t.name}`
        const mcpTool: AgentTool<Record<string, unknown>, unknown> = {
          name: fullName,
          source: 'mcp',
          serverId,
          description: t.description || `MCP tool ${t.name} from ${serverId}`,
          inputSchema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<
            string,
            unknown
          >,
          risk,
          timeoutMs: cfg.timeoutMs ?? 30000,
          execute: async (input) => {
            return client.callTool({
              name: t.name,
              arguments:
                input && typeof input === 'object' && !Array.isArray(input) ? input : {},
            })
          },
        }
        this.registry.register(mcpTool as AgentTool)
      }

      const health: McpServerHealth = {
        serverId,
        transport: cfg.transport,
        enabled: true,
        status: 'connected',
        toolCount: tools.length,
        latencyMs,
        pid: typeof transport.pid === 'number' ? transport.pid : undefined,
        updatedAt: Date.now(),
      }
      this.healthMap.set(serverId, health)
      this.connections.set(serverId, { serverId, config: cfg, client, transport, health })
    } catch (err) {
      if (transport) {
        await transport.close().catch(() => undefined)
      }
      this.registry.unregisterByPrefix(`mcp.${serverId}.`)
      this.healthMap.set(serverId, {
        serverId,
        transport: cfg.transport,
        enabled: true,
        status: 'error',
        toolCount: 0,
        lastError: err instanceof Error ? err.message : String(err),
        updatedAt: Date.now(),
      })
    }
  }

  async disposeAll(): Promise<void> {
    const entries = Array.from(this.connections.values())
    this.connections.clear()
    this.registry.unregisterByPrefix('mcp.')

    await Promise.all(
      entries.map(async (conn) => {
        try {
          await conn.client.close()
        } catch {
          // ensure transport is still closed below
        }
        try {
          await conn.transport.close()
        } catch {
          // best-effort teardown
        }
        this.healthMap.set(conn.serverId, {
          ...conn.health,
          status: 'stopped',
          toolCount: 0,
          updatedAt: Date.now(),
        })
      })
    )
  }
}
