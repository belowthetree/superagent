import type { AgentConfig, AgentEvent } from '@superagent/shared'
import type { AgentRuntimeAdapter } from '@superagent/host-kernel'

export interface ExternalRuntimeOptions {
  id: string
  label: string
  getConfig: () => Promise<AgentConfig>
  probeAvailability?: (cfg: AgentConfig['externalRuntimes'][string] | undefined) => Promise<{
    ok: boolean
    reason?: string
  }>
}

/**
 * Placeholder/bridge adapter for external agent runtimes (e.g. Paseo, OpenCode/ACP).
 * Defaults to disabled; emits explicit `run-error` with `fallbackRuntimeId: 'builtin'`
 * when unavailable or disconnected rather than silently mutating a user's session.
 */
export function createExternalRuntimeBridge(opts: ExternalRuntimeOptions): AgentRuntimeAdapter {
  return {
    id: opts.id,
    label: opts.label,
    kind: 'external',
    async isAvailable() {
      const cfg = await opts.getConfig()
      const entry = cfg.externalRuntimes?.[opts.id]
      if (!entry?.enabled) {
        return { ok: false, reason: `${opts.label} 未在 desk.patch.yml 中启用（默认关闭）` }
      }
      if (opts.probeAvailability) {
        return opts.probeAvailability(entry)
      }
      if (!entry.endpoint && !entry.command) {
        return { ok: false, reason: `${opts.label} 缺少 endpoint 或 command 连接配置` }
      }
      return { ok: false, reason: `${opts.label} 外部桥接协议尚未连接，可切回 builtin 智体` }
    },
    async sendTurn(req, emit, signal) {
      if (signal.aborted) {
        emit({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: opts.id,
          ts: Date.now(),
        })
        return
      }
      const status = await this.isAvailable()
      emit({
        type: 'run-error',
        sessionId: req.sessionId,
        runId: req.runId,
        runtimeId: opts.id,
        error: status.reason ?? `${opts.label} 当前不可用`,
        fallbackRuntimeId: 'builtin',
        ts: Date.now(),
      })
    },
    async cancel() {
      // No live external subscription in default placeholder bridge
    },
  }
}
