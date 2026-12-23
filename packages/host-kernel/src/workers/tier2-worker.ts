import vm from 'node:vm'

/**
 * Tier 2 isolated backend worker executed via Electron `utilityProcess.fork()`.
 * Responds to watchdog pings and executes plugin `host.js` inside a restricted vm context.
 */
const port = (process as unknown as { parentPort?: { on: Function; postMessage: Function } }).parentPort

if (port) {
  let pluginId = 'unknown'

  port.on('message', (event: { data: { type?: string; seq?: number; pluginId?: string; code?: string } }) => {
    const msg = event?.data
    if (!msg) return

    if (msg.type === 'ping') {
      port.postMessage({ type: 'pong', pluginId, seq: msg.seq, ts: Date.now() })
      return
    }

    if (msg.type === 'hang') {
      // Deliberate infinite loop for Phase 5 circuit-breaker verification
      // eslint-disable-next-line no-constant-condition
      while (true) {
        // spin until main process kills utilityProcess
      }
    }

    if (msg.type === 'init') {
      pluginId = msg.pluginId || 'unknown'
      const code = msg.code || ''
      if (!code.trim()) return

      try {
        const sandbox = {
          console: {
            log: (..._a: unknown[]) => undefined,
            warn: (..._a: unknown[]) => undefined,
            error: (..._a: unknown[]) => undefined,
          },
          setInterval,
          clearInterval,
          setTimeout,
          clearTimeout,
          emitBus(topic: string, payload: unknown) {
            port.postMessage({ type: 'bus:publish', topic, payload })
          },
        }
        const ctx = vm.createContext(sandbox, {
          codeGeneration: { strings: false, wasm: false },
        })
        const script = new vm.Script(code, { filename: `${pluginId}.worker.js` })
        script.runInContext(ctx, { timeout: 2000 })
      } catch (err) {
        port.postMessage({
          type: 'error',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  })
}
