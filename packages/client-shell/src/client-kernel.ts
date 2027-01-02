import { Context, Service } from '@deepseek-ai/cordis'
import type { DeskHostBridge, RpcEventFrame, WindowRole } from '@superagent/shared'

declare global {
  interface Window {
    deskHost?: DeskHostBridge
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    rpc: HostRpcService
  }
  interface Events {
    'host:event': (frame: RpcEventFrame) => void
  }
}

export class HostRpcService extends Service {
  static readonly provide = 'rpc'
  private readonly bridge: DeskHostBridge
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>()
  private readonly syncedEvents = new Set<string>()
  private initializedSync = false
  private syncScheduled = false
  private disposed = false

  constructor(ctx: Context, bridge: DeskHostBridge) {
    super(ctx, 'rpc')
    this.bridge = bridge

    // 初始化同步空订阅集，阻止主进程在按需组件挂载前向辅助窗口投递无关广播
    this.flushSubscriptions()

    const unsub = bridge.onEvent((frame) => {
      if (frame.event === 'host:rebooted') {
        // 宿主进程内热重启后新 IpcGatewayService 的订阅表已重置，立即重新上报本窗口当前订阅集
        this.initializedSync = false
        this.syncedEvents.clear()
        this.flushSubscriptions()
      }
      ctx.emit('host:event', frame)
      const set = this.listeners.get(frame.event)
      if (!set) return
      for (const fn of set) {
        try {
          fn(frame.payload)
        } catch {
          // 隔离 UI 订阅者抛出的异常
        }
      }
    })
    ctx.effect(
      () => () => {
        this.disposed = true
        unsub()
      },
      'host-rpc:on-event'
    )
  }

  private flushSubscriptions(): void {
    if (this.disposed || typeof this.bridge.setSubscribedEvents !== 'function') return
    const next = Array.from(this.listeners.keys())
    if (
      this.initializedSync &&
      next.length === this.syncedEvents.size &&
      next.every((ev) => this.syncedEvents.has(ev))
    ) {
      return
    }
    this.initializedSync = true
    this.syncedEvents.clear()
    for (const ev of next) {
      this.syncedEvents.add(ev)
    }
    try {
      this.bridge.setSubscribedEvents(next)
    } catch {
      // 忽略窗口关闭瞬间的 IPC 异常
    }
  }

  private scheduleUnsubscribeFlush(): void {
    if (this.syncScheduled || this.disposed || typeof this.bridge.setSubscribedEvents !== 'function') {
      return
    }
    this.syncScheduled = true
    queueMicrotask(() => {
      this.syncScheduled = false
      this.flushSubscriptions()
    })
  }

  get role(): WindowRole {
    return this.bridge.getWindowRole()
  }

  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return this.bridge.invoke<T>(method, ...args)
  }

  on<T = unknown>(event: string, handler: (payload: T) => void): () => void {
    let set = this.listeners.get(event)
    const isNewEvent = !set
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    const wrapped = handler as (payload: unknown) => void
    set.add(wrapped)
    if (isNewEvent && !this.syncedEvents.has(event)) {
      // 新增事件立即同步通知主进程，确保紧随其后的 invoke 触发的广播不会漏收
      this.flushSubscriptions()
    }
    return () => {
      set?.delete(wrapped)
      if (set && set.size === 0) {
        this.listeners.delete(event)
        // 微任务合并退订，避免 React StrictMode 挂载-卸载-重挂载产生三次 IPC 往返
        this.scheduleUnsubscribeFlush()
      }
    }
  }

  setOverlayInteractive(interactive: boolean): Promise<void> {
    return this.bridge.setOverlayInteractive(interactive)
  }

  sendHeartbeat(): void {
    this.bridge.sendHeartbeat()
  }
}

function getBrowserHostGlobal(): { location?: { hash?: string }; deskHost?: DeskHostBridge } {
  return globalThis as unknown as { location?: { hash?: string }; deskHost?: DeskHostBridge }
}

function createFallbackBridge(): DeskHostBridge {
  const hash = (getBrowserHostGlobal().location?.hash || '').replace(/^#\/?/, '').toLowerCase()
  const role: WindowRole = hash.startsWith('overlay-dock')
    ? 'overlay-dock'
    : hash.startsWith('overlay')
      ? 'overlay'
      : hash.startsWith('widget-window')
        ? 'widget-window'
        : hash.startsWith('agent-home')
          ? 'agent-home'
          : hash.startsWith('recovery')
            ? 'recovery'
            : 'desktop'
  return {
    invoke: async () => {
      throw new Error('deskHost preload bridge unavailable')
    },
    onEvent: () => () => undefined,
    sendHeartbeat: () => undefined,
    getWindowRole: () => role,
    setOverlayInteractive: async () => undefined,
  }
}

export interface ClientKernel {
  ctx: Context
  rpc: HostRpcService
  dispose: () => Promise<void>
}

export function createClientKernel(): ClientKernel {
  const ctx = new Context()
  const bridge = getBrowserHostGlobal().deskHost ?? createFallbackBridge()
  const rpc = new HostRpcService(ctx, bridge)
  return {
    ctx,
    rpc,
    dispose: () => ctx.fiber.dispose(),
  }
}
