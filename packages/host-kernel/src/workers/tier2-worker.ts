import vm from 'node:vm'
import * as nodeBuffer from 'node:buffer'
import * as nodeEvents from 'node:events'
import * as nodeStream from 'node:stream'
import * as nodeStringDecoder from 'node:string_decoder'
import * as nodeUrl from 'node:url'
import * as nodeUtil from 'node:util'
import * as nodeCrypto from 'node:crypto'
import * as nodeZlib from 'node:zlib'
import * as nodeQuerystring from 'node:querystring'
import * as nodePath from 'node:path'
import { SAFE_TIER2_HOST_BUILTINS } from '@superagent/shared'

const SAFE_CJS_MODULE_MAP: Record<string, unknown> = {
  buffer: nodeBuffer,
  events: nodeEvents,
  stream: nodeStream,
  string_decoder: nodeStringDecoder,
  url: nodeUrl,
  util: nodeUtil,
  crypto: nodeCrypto,
  zlib: nodeZlib,
  querystring: nodeQuerystring,
  path: nodePath,
}

const SAFE_CJS_BUILTINS: Record<string, unknown> = {}
for (const name of SAFE_TIER2_HOST_BUILTINS) {
  if (Object.prototype.hasOwnProperty.call(SAFE_CJS_MODULE_MAP, name)) {
    SAFE_CJS_BUILTINS[name] = SAFE_CJS_MODULE_MAP[name]
  }
}

function createSafeRequire(pluginId: string): (spec: string) => unknown {
  return (spec: string) => {
    if (typeof spec !== 'string' || !spec) {
      throw new Error(`Invalid require() specifier in plugin "${pluginId}"`)
    }
    if (/\.node(?:$|[?#])/i.test(spec)) {
      throw new Error(`Native addon require("${spec}") is forbidden in Tier 2 CJS sandbox`)
    }
    const normalized = spec.startsWith('node:') ? spec.slice(5) : spec
    if (Object.prototype.hasOwnProperty.call(SAFE_CJS_BUILTINS, normalized)) {
      return SAFE_CJS_BUILTINS[normalized]
    }
    throw new Error(
      `Module "${spec}" is forbidden in Tier 2 CJS sandbox for plugin "${pluginId}"`
    )
  }
}

export interface ExecuteWorkerCodeOptions {
  pluginId: string
  code: string
  format?: 'script' | 'cjs'
  emitBus: (topic: string, payload: unknown) => void
  timeoutMs?: number
}

export interface ExecuteWorkerCodeResult {
  ok: boolean
  exports?: unknown
  error?: string
}

/**
 * Executes either legacy inline Tier 2 `host.js` or prebuilt `.deskp` v2 `host.cjs`
 * inside a restricted `node:vm` context with VM-realm wrappers and an allowlisted `require()`.
 *
 * Security model (defense-in-depth):
 * - Layer 1 (here): VM-realm wrapper functions prevent direct `this` / `module` / `emitBus` /
 *   `require` `.constructor.constructor` escapes to the host realm's `Function`, and bound
 *   both module load AND `activate()` / exported function invocation by `timeoutMs`.
 * - Layer 2 (authoritative OS boundary): `SandboxHostService.mountTier2View()` spawns Electron
 *   `utilityProcess.fork()` with `--permission --allow-fs-read=<workerDir>`, blocking fs writes,
 *   arbitrary fs reads, child processes, worker threads, and native `.node` addons at process level.
 */
export function executeWorkerCode(options: ExecuteWorkerCodeOptions): ExecuteWorkerCodeResult {
  const { pluginId, code, format = 'script', emitBus, timeoutMs = 2000 } = options
  if (!code.trim()) return { ok: true }

  const safeRequire = createSafeRequire(pluginId)
  const isCjs = format === 'cjs'

  try {
    const ctx = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    })

    // Install VM-realm wrappers so callbacks, module, exports, and thrown errors stay inside the VM realm.
    const bootstrapFn = vm.runInContext(
      `(function (host) {
        const g = globalThis;
        const wrapErr = (err) => new Error(err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err));
        const noop = () => undefined;
        const vmEmitBus = (topic, payload) => {
          try {
            return host.emitBus(String(topic), payload);
          } catch (err) {
            throw wrapErr(err);
          }
        };
        const vmSetTimeout = (fn, ms) => {
          try {
            if (typeof fn !== 'function') throw new TypeError('setTimeout callback must be a function');
            return host.setTimeout(() => { fn(); }, Number(ms) || 0);
          } catch (err) {
            throw wrapErr(err);
          }
        };
        const vmSetInterval = (fn, ms) => {
          try {
            if (typeof fn !== 'function') throw new TypeError('setInterval callback must be a function');
            return host.setInterval(() => { fn(); }, Number(ms) || 0);
          } catch (err) {
            throw wrapErr(err);
          }
        };
        const vmClearTimeout = (id) => {
          try { return host.clearTimeout(id); } catch (err) { throw wrapErr(err); }
        };
        const vmClearInterval = (id) => {
          try { return host.clearInterval(id); } catch (err) { throw wrapErr(err); }
        };

        g.console = { log: noop, warn: noop, error: noop };
        g.Buffer = host.Buffer;
        g.URL = host.URL;
        g.URLSearchParams = host.URLSearchParams;
        g.TextEncoder = host.TextEncoder;
        g.TextDecoder = host.TextDecoder;
        g.setTimeout = vmSetTimeout;
        g.clearTimeout = vmClearTimeout;
        g.setInterval = vmSetInterval;
        g.clearInterval = vmClearInterval;
        g.emitBus = vmEmitBus;
        g.superagentHost = { pluginId: host.pluginId, emitBus: vmEmitBus };

        if (host.isCjs) {
          const vmRequire = (spec) => {
            try {
              return host.require(String(spec));
            } catch (err) {
              throw wrapErr(err);
            }
          };
          const mod = { exports: {} };
          g.module = mod;
          g.exports = mod.exports;
          g.require = vmRequire;
        }
      })`,
      ctx,
      { filename: `${pluginId}.bootstrap.js`, timeout: timeoutMs }
    ) as (host: Record<string, unknown>) => void

    bootstrapFn({
      pluginId,
      isCjs,
      emitBus,
      require: safeRequire,
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    })

    const filename = isCjs ? `${pluginId}.host.cjs` : `${pluginId}.worker.js`
    const script = new vm.Script(code, { filename })
    script.runInContext(ctx, { timeout: timeoutMs })

    if (isCjs) {
      const activateScript = new vm.Script(
        `(function () {
          const mod = globalThis.module;
          const exp = mod && mod.exports;
          const api = globalThis.superagentHost;
          if (typeof exp === 'function') {
            exp(api);
          } else if (exp && typeof exp === 'object' && typeof exp.activate === 'function') {
            exp.activate(api);
          }
          return exp;
        })()`,
        { filename: `${pluginId}.activate.js` }
      )
      const exp = activateScript.runInContext(ctx, { timeout: timeoutMs })
      return { ok: true, exports: exp }
    }
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Tier 2 isolated backend worker executed via Electron `utilityProcess.fork()`.
 * Responds to watchdog pings and executes plugin `host.js` or prebuilt `host.cjs`
 * inside a restricted vm context.
 */
const port = (process as unknown as { parentPort?: { on: Function; postMessage: Function } }).parentPort

if (port) {
  let pluginId = 'unknown'

  port.on(
    'message',
    (event: {
      data: { type?: string; seq?: number; pluginId?: string; code?: string; format?: 'script' | 'cjs' }
    }) => {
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
        const res = executeWorkerCode({
          pluginId,
          code: msg.code || '',
          format: msg.format === 'cjs' ? 'cjs' : 'script',
          emitBus(topic: string, payload: unknown) {
            port.postMessage({ type: 'bus:publish', topic, payload })
          },
        })
        if (!res.ok && res.error) {
          port.postMessage({ type: 'error', error: res.error })
        }
      }
    }
  )
}
