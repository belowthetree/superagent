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

  constructor(ctx: Context, bridge: DeskHostBridge) {
    super(ctx, 'rpc')
    this.bridge = bridge

    const unsub = bridge.onEvent((frame) => {
      ctx.emit('host:event', frame)
      const set = this.listeners.get(frame.event)
      if (!set) return
      for (const fn of set) {
        try {
          fn(frame.payload)
        } catch {
          // isolate UI subscriber errors
        }
      }
    })
    ctx.effect(() => unsub, 'host-rpc:on-event')
  }

  get role(): WindowRole {
    return this.bridge.getWindowRole()
  }

  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    return this.bridge.invoke<T>(method, ...args)
  }

  on<T = unknown>(event: string, handler: (payload: T) => void): () => void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    const wrapped = handler as (payload: unknown) => void
    set.add(wrapped)
    return () => {
      set?.delete(wrapped)
      if (set && set.size === 0) {
        this.listeners.delete(event)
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

function createFallbackBridge(): DeskHostBridge {
  const hash = (window.location.hash || '').replace(/^#\/?/, '').toLowerCase()
  const role: WindowRole = hash.startsWith('overlay')
    ? 'overlay'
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
  const bridge = window.deskHost ?? createFallbackBridge()
  const rpc = new HostRpcService(ctx, bridge)
  return {
    ctx,
    rpc,
    dispose: () => ctx.fiber.dispose(),
  }
}
