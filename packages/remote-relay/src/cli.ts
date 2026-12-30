import { startNodeRelayServer } from './node-server'

function readIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

async function main(): Promise<void> {
  const port = readIntEnv('PORT', 8787)
  const host = process.env.HOST?.trim() || '0.0.0.0'
  const joinToken = process.env.RELAY_JOIN_TOKEN?.trim() || undefined
  const maxClientsPerRoute = readIntEnv('RELAY_MAX_CLIENTS_PER_ROUTE', 16)
  const rateLimitMaxConnections = readIntEnv('RELAY_RATE_LIMIT_MAX', 60)
  const rateLimitWindowMs = readIntEnv('RELAY_RATE_LIMIT_WINDOW_MS', 60_000)
  const trustProxy = process.env.RELAY_TRUST_PROXY === '1' || process.env.RELAY_TRUST_PROXY === 'true'

  const relay = await startNodeRelayServer({
    host,
    port,
    joinToken,
    maxClientsPerRoute,
    rateLimitMaxConnections,
    rateLimitWindowMs,
    trustProxy,
  })

  console.log(`[remote-relay] listening on ${relay.url} (joinToken=${joinToken ? 'enabled' : 'disabled'})`)

  let closing = false
  const shutdown = () => {
    if (closing) return
    closing = true
    void relay
      .close()
      .catch(() => undefined)
      .finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error('[remote-relay] failed to start:', err)
  process.exit(1)
})
