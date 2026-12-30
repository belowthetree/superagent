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

export interface IpcSenderLike {
  id: number
  isDestroyed?: () => boolean
  once?: (event: 'destroyed', listener: () => void) => void
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, method: string, args: unknown[]) => Promise<unknown>): void
  removeHandler(channel: string): void
  on?(channel: string, listener: (event: { sender?: IpcSenderLike }, ...args: any[]) => void): void
  removeListener?(channel: string, listener: (...args: any[]) => void): void
}

const ALWAYS_BROADCAST_EVENTS = new Set<string>(['host:rebooted'])

/**
 * 统一的薄层 RPC 网关 + 跨插件事件总线。
 * 每次 `expose()` 与 `subscribeBus()` 调用都会通过 `this.ctx.effect()` 注册销毁函数，
 * 因此卸载调用方 Cordis 插件时会自动撤销其 IPC 端点和监听器。
 */
export class IpcGatewayService extends Service {
  static readonly provide = 'gateway'

  private readonly ownerCtx: Context
  private readonly handlers = new Map<string, HandlerRecord>()
  private readonly busSubscribers = new Map<string, Set<(payload: unknown, sourcePluginId: string) => void>>()
  private readonly knownTopics = new Set<string>(['clipboard:changed', 'theme:changed', 'system:metrics'])
  private readonly eventSinks = new Set<(frame: RpcEventFrame) => void>()
  private readonly subscribedEventsByWcId = new Map<number, Set<string>>()
  private readonly trackedDestroyWcIds = new Set<number>()

  constructor(ctx: Context, ipcMain?: IpcMainLike) {
    super(ctx, 'gateway')
    this.ownerCtx = ctx

    if (ipcMain) {
      const channel = 'cordis:rpc'
      ipcMain.handle(channel, async (_event, method: string, args: unknown[]) => {
        return this.invokeLocal(method, Array.isArray(args) ? args : [])
      })
      const subChannel = 'cordis:set-subs'
      const onSetSubs = (ev: { sender?: IpcSenderLike }, rawEvents: unknown) => {
        const sender = ev?.sender
        if (!sender || typeof sender.id !== 'number') return
        if (sender.isDestroyed?.()) return
        const nextSet = new Set<string>()
        if (Array.isArray(rawEvents)) {
          for (const item of rawEvents) {
            if (typeof item === 'string' && item.length > 0) {
              nextSet.add(item)
            }
          }
        }
        this.subscribedEventsByWcId.set(sender.id, nextSet)
        if (!this.trackedDestroyWcIds.has(sender.id) && typeof sender.once === 'function') {
          const wcId = sender.id
          this.trackedDestroyWcIds.add(wcId)
          sender.once('destroyed', () => {
            this.subscribedEventsByWcId.delete(wcId)
            this.trackedDestroyWcIds.delete(wcId)
          })
        }
      }
      ipcMain.on?.(subChannel, onSetSubs)
      ctx.effect(() => () => {
        ipcMain.removeHandler(channel)
        ipcMain.removeListener?.(subChannel, onSetSubs)
        this.subscribedEventsByWcId.clear()
        this.trackedDestroyWcIds.clear()
      }, 'ipc-gateway:main-handle')
    }

    // 核心自省 RPC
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
   * 暴露一个绑定到调用方插件 Cordis fiber 的 RPC 方法。
   * 当调用方 fiber 被销毁时，该 RPC 处理器会自动移除。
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
        // 隔离出错的窗口 sink
      }
    }
    const deps = this.ownerCtx.get('hostDeps')
    const windows = deps?.getAllWindows?.() ?? []
    for (const win of windows) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        const wcId = (win.webContents as { id?: number }).id
        if (typeof wcId === 'number' && !ALWAYS_BROADCAST_EVENTS.has(event)) {
          const subs = this.subscribedEventsByWcId.get(wcId)
          if (subs !== undefined && !subs.has(event)) {
            continue
          }
        }
        try {
          win.webContents.send('cordis:event', frame)
        } catch {
          // 忽略窗口销毁过程中的竞态异常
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
          // 隔离订阅者异常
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
