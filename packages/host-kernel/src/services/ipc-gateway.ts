import { Service, type Context } from '@deepseek-ai/cordis'
import type { RpcEventFrame } from '@superagent/shared'
import '../types'

export type RpcHandler = (...args: any[]) => unknown | Promise<unknown>

export interface RpcHandlerMeta {
  description?: string
  pluginId?: string
}

interface HandlerRecord {
  fn: RpcHandler
  meta?: RpcHandlerMeta
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, method: string, args: unknown[]) => Promise<unknown>): void
  removeHandler(channel: string): void
}

/**
 * Unified thin RPC gateway + cross-plugin Event Bus.
 * Every `expose()` and `subscribeBus()` call registers a disposer via `this.ctx.effect()`,
 * so unloading the calling Cordis plugin automatically revokes its IPC endpoints and listeners.
 */
export class IpcGatewayService extends Service {
  static readonly provide = 'gateway'

  private readonly ownerCtx: Context
  private readonly handlers = new Map<string, HandlerRecord>()
  private readonly busSubscribers = new Map<string, Set<(payload: unknown, sourcePluginId: string) => void>>()
  private readonly knownTopics = new Set<string>(['clipboard:changed', 'theme:changed', 'system:metrics'])
  private readonly eventSinks = new Set<(frame: RpcEventFrame) => void>()

  constructor(ctx: Context, ipcMain?: IpcMainLike) {
    super(ctx, 'gateway')
    this.ownerCtx = ctx

    if (ipcMain) {
      const channel = 'cordis:rpc'
      ipcMain.handle(channel, async (_event, method: string, args: unknown[]) => {
        return this.invokeLocal(method, Array.isArray(args) ? args : [])
      })
      ctx.effect(() => () => {
        ipcMain.removeHandler(channel)
      }, 'ipc-gateway:main-handle')
    }

    // Core introspection RPCs
    this.expose('gateway.listMethods', () => this.listMethods(), {
      description: 'List active RPC method names registered on the host gateway',
    })
    this.expose('bus.publish', (topic: string, payload?: unknown) => {
      this.publishBus(topic, payload, 'shell')
      return true
    }, { description: 'Publish an event onto the cross-plugin event bus' })
    this.expose('bus.listTopics', () => this.listTopics(), {
      description: 'List active event bus topics',
    })
  }

  /**
   * Expose an RPC method bound to the caller plugin's Cordis fiber.
   * When the caller fiber is disposed, the RPC handler is automatically removed.
   */
  expose(method: string, fn: RpcHandler, meta?: RpcHandlerMeta): () => void {
    const record: HandlerRecord = { fn, meta }
    const callerCtx = this.ctx
    if (this.handlers.has(method)) {
      throw new Error(`RPC method already exposed: ${method}`)
    }
    this.handlers.set(method, record)
    const disposer = callerCtx.effect(() => {
      return () => {
        if (this.handlers.get(method) === record) {
          this.handlers.delete(method)
        }
      }
    }, `gateway.expose(${method})`)
    return () => {
      void disposer()
    }
  }

  hasMethod(method: string): boolean {
    return this.handlers.has(method)
  }

  listMethods(): string[] {
    return Array.from(this.handlers.keys()).sort()
  }

  listMethodDetails(): Array<{ method: string; description?: string; pluginId?: string }> {
    return Array.from(this.handlers.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([method, rec]) => ({
        method,
        description: rec.meta?.description,
        pluginId: rec.meta?.pluginId,
      }))
  }

  async invokeLocal<T = unknown>(method: string, args: unknown[] = []): Promise<T> {
    const rec = this.handlers.get(method)
    if (!rec) {
      throw new Error(`Unknown RPC method: ${method}`)
    }
    return (await rec.fn(...args)) as T
  }

  addEventSink(sink: (frame: RpcEventFrame) => void): () => void {
    this.eventSinks.add(sink)
    return () => {
      this.eventSinks.delete(sink)
    }
  }

  broadcast<T = unknown>(event: string, payload: T): void {
    const frame: RpcEventFrame<T> = {
      event,
      payload,
      ts: Date.now(),
    }
    for (const sink of this.eventSinks) {
      try {
        sink(frame)
      } catch {
        // isolate failing window sink
      }
    }
    const deps = this.ownerCtx.get('hostDeps')
    const windows = deps?.getAllWindows?.() ?? []
    for (const win of windows) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        try {
          win.webContents.send('cordis:event', frame)
        } catch {
          // ignore race during window teardown
        }
      }
    }
  }

  publishBus(topic: string, payload: unknown, sourcePluginId = 'host'): void {
    if (!topic || typeof topic !== 'string') return
    this.knownTopics.add(topic)
    const subs = this.busSubscribers.get(topic)
    if (subs) {
      for (const fn of subs) {
        try {
          fn(payload, sourcePluginId)
        } catch {
          // isolate subscriber error
        }
      }
    }
    this.ownerCtx.emit('bus:message', topic, payload, sourcePluginId)
    this.broadcast('bus:event', { topic, payload, sourcePluginId })
  }

  subscribeBus(topic: string, fn: (payload: unknown, sourcePluginId: string) => void): () => void {
    this.knownTopics.add(topic)
    let set = this.busSubscribers.get(topic)
    if (!set) {
      set = new Set()
      this.busSubscribers.set(topic, set)
    }
    set.add(fn)
    const disposer = this.ctx.effect(() => {
      return () => {
        set?.delete(fn)
        if (set && set.size === 0) {
          this.busSubscribers.delete(topic)
        }
      }
    }, `gateway.subscribeBus(${topic})`)
    return () => {
      void disposer()
    }
  }

  listTopics(): string[] {
    return Array.from(this.knownTopics).sort()
  }
}
